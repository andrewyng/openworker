import { test } from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { CLI, call, here, plan, sandbox, shell, skipWithoutHost, until } from "./helpers.mjs";

// These drive the CLI through a real pseudo-terminal, which needs Python 3 on macOS or Linux.
let python = process.platform === "win32" ? undefined : "python3";
try {
  if (python) execFileSync(python, ["--version"], { stdio: "ignore" });
} catch {
  python = undefined;
}
const opts = { skip: skipWithoutHost || (python ? false : "Needs python3 and a Unix terminal"), timeout: 120_000 };
const write = (path, content) => call("coding__write_file", { path, content });

/** Play (wait for, then type) steps against the CLI in a terminal. Resolves with the screen text. */
function terminal(s, steps, args = ["solo"]) {
  return new Promise((resolve, reject) => {
    execFile(
      python,
      [join(here, "pty_drive.py"), JSON.stringify(steps), process.execPath, CLI, ...args],
      { cwd: s.work, env: { ...s.env, NO_COLOR: "" }, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}
const PROMPT = "› $";
const CTRL_C = "\u0003";

test("a local Lead prepares the workspace without interrupting for verification", opts, async t => {
  const s = await sandbox(t);
  const run=()=>terminal(s, [
    {expect:PROMPT,send:plan([call("workspace__prepare", {})])+"\r"},
    {expect:"Worked for .*› $",send:"/exit\r",timeout:30},
  ], []);
  const first=await run();
  assert.match(first.slice(-500),/\[pty\] ok/);
  assert.doesNotMatch(first,/How should we verify implementation work/);
  const second=await run();
  assert.match(second.slice(-500),/\[pty\] ok/);
  assert.doesNotMatch(second,/How should we verify implementation work/);
});

test("a clean team profile shows the cloud and local choices and enters API key setup", opts, async t => {
  const s = await sandbox(t);
  delete s.env.ANTHROPIC_API_KEY;
  s.env.OW_HOME = join(s.root, "trial-profile");
  const screen = await terminal(s, [
    {expect:"1. Enter an API key.*2. Continue with ChatGPT.*3. Connect vLLM.*4. Connect Ollama", send:"1"},
    {expect:"Model providers.*Anthropic", send:"q"},
  ], []);
  assert.doesNotMatch(screen,/Add custom provider/);
  assert.deepEqual(readdirSync(s.work), []);
  assert.ok(existsSync(join(s.env.OW_HOME, "projects")));
  assert.ok(!existsSync(join(s.home, "projects")));
  assert.deepEqual(screen.split("Set up a token provider")[0].match(/◠    ◠|─    ─/g),
    ["◠    ◠","─    ─","◠    ◠","─    ─","◠    ◠"]);
  assert.match(screen, /▟██████████▙ +OpenWorker Agent Teams CLI[\s\S]*v\S+[\s\S]*Set up a token provider/);
  assert.match(screen, /\[pty\] ok, exit status 130/);
});

for(const [name,selection] of [["vllm","3"],["ollama","4"],["llamacpp","5"]]){
  test("first-run setup starts a native team with "+name,opts,async t=>{
    const s=await sandbox(t);
    delete s.env.ANTHROPIC_API_KEY;
    s.env.OW_HOME=join(s.root,"local-profile");
    const {createServer}=await import("node:http");
    const server=createServer((req,res)=>{
      if(name==="llamacpp" && req.url==="/v1/chat/completions") {
        res.setHeader("Content-Type","application/json");
        res.end(JSON.stringify({choices:[{message:{content:"OK"}}]}));
        return;
      }
      if(req.url!=="/v1/models"){res.writeHead(404).end();return;}
      res.setHeader("Content-Type","application/json");
      res.end(JSON.stringify({data:[{id:"fixture/alpha"},{id:"fixture/beta"}]}));
    });
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    t.after(()=>new Promise(resolve=>server.close(resolve)));
    const endpoint="http://127.0.0.1:"+server.address().port+"/v1";
    const screen=await terminal(s,[
      {expect:"Connect Ollama.*Esc back",send:selection},
      {expect:"Server base URL",send:endpoint+"\r"},
      ...(name==="llamacpp" ? [{expect:"Optional llama.cpp key",send:"\r"},{expect:"Choose a llama.cpp model.*fixture/beta",send:"2"}] :
        [{expect:"Choose your first model.*fixture/beta",send:"2"}]),
      {expect:PROMPT,send:"/status\r"},
      {expect:"Session.*Team lead.*"+name+"/fixture/beta.*› $",send:"/exit\r"},
    ],[]);
    assert.match(screen,/\[pty\] ok, exit status 0/);
    assert.doesNotMatch(screen,/Provider ID ›|API key \(hidden\)/);
    assert.deepEqual(readdirSync(s.work),[]);
  });
}

test("in a terminal: type a request, approve it, see the result, leave", opts, async (t) => {
  const s = await sandbox(t);
  const screen = await terminal(s, [
    { expect: PROMPT, send: plan([write("a.txt", "one\ntwo\n")]) + "\r" },
    { expect: "› 1. Allow once", send: "y\r" },
    { expect: "Worked for \\d+s.*› $", send: "/status\r" },
    { expect: "Tokens.*\\s+› $", send: "/exit\r" },
  ]);
  assert.match(screen, /\[pty\] ok, exit status 0/);
  assert.match(screen, /Create file a\.txt\s+1  one\s+2  two/);
  assert.match(screen, /Wrote 1 file/);
  assert.match(screen, /Session saved/);
  assert.ok(existsSync(join(s.work, "a.txt")));
});

test("page full write and patch proposals, grant writes for the session and deny a patch with feedback", opts, async t => {
  const s = await sandbox(t);
  const text = Array.from({length: 42}, (_, i) => "round-" + (i + 1)).join("\n") + "\n";
  const patch = "*** Begin Patch\n*** Add File: bonus.txt\n" + text.trimEnd().split("\n").map(x => "+" + x).join("\n") + "\n*** End Patch";
  const down = "\x1b[6~", up = "\x1b[5~";
  const steps = [write("levels.txt", text), write("second.txt", "second"), call("coding__apply_patch", {patch})];
  const output = await terminal(s, [
    {expect: PROMPT, send: plan(steps) + "\r"},
    {expect: "› 1. Allow once", send: down.repeat(8)},
    {expect: "42  round-42", send: up},
    {expect: "Lines 33–40 of 42", send: "\x1b[B\r"},
    {expect: "Apply patch.*bonus.txt.*› 1. Allow once", send: down.repeat(8)},
    {expect: "\\*\\*\\* End Patch", send: "3"},
    {expect: "› 3. Don’t allow +Type a reason \\(optional\\)", send: "Keep the existing levels\r"},
    {expect: "Worked for .*› $", send: "/exit\r"},
  ]);
  assert.match(output, /\[pty\] ok, exit status 0/);
  assert.match(output, /Allow file writes for this session/);
  assert.equal(readFileSync(join(s.work, "levels.txt"), "utf8"), text);
  assert.equal(readFileSync(join(s.work, "second.txt"), "utf8"), "second");
  assert.equal(existsSync(join(s.work, "bonus.txt")), false);
  const projects = join(s.home, "projects");
  const database = join(projects, readdirSync(projects)[0], "state", "runtime.sqlite3");
  const Database = (await import("better-sqlite3")).default;
  const db = new Database(database, {readonly:true});
  try {
    assert.ok(db.prepare("SELECT 1 FROM events WHERE kind = 'tool_finished' AND data LIKE ?").get("%Keep the existing levels%"));
  } finally { db.close(); }
});

test("a custom question answer reaches the Lead and a file overwrite shows a numbered diff", opts, async t => {
  const s = await sandbox(t);
  s.env.KEEP_ANSI = "1";
  const {writeFileSync} = await import("node:fs");
  writeFileSync(join(s.work,"game.txt"), "Neon Alley\nPixel Plains\nBoss Room\n");
  const question = call("ask_user", {question:"What should I change?", options:["Rename — Change a level name","Sort — Order all levels"]});
  const output = await terminal(s, [
    {expect:PROMPT, send:plan([question, write("game.txt","Neon Alley\nLava Plains\nBoss Room\n")])+"\r"},
    {expect:"› 1. Rename",send:"3"},
    {expect:"› 3. Type something else",send:"Change the middle level\r"},
    {expect:"Edit file game.txt.*› 1. Allow once",send:"1\r"},
    {expect:"Worked for .*› $",send:"/exit\r"},
  ]);
  assert.match(output,/\[pty\] ok, exit status 0/);
  assert.match(output,/What should I change\? → Change the middle level/);
  assert.match(output,/\x1b\[2m *2 \x1b\[22m\x1b\[48;5;52m-Pixel Plains/);
  assert.match(output,/\x1b\[2m *2 \x1b\[22m\x1b\[48;5;22m\+Lava Plains/);
  assert.match(output,/\x1b\[2m *3 \x1b\[22m Boss Room/);
  assert.equal(readFileSync(join(s.work,"game.txt"),"utf8"), "Neon Alley\nLava Plains\nBoss Room\n");
});

test("question picker accepts a numbered choice and Escape cancels a later question", opts, async t => {
  const s = await sandbox(t);
  const ask = call("ask_user", {question:"Pick a game", options:["Snake","Pong"]});
  const screen = await terminal(s, [
    {expect:PROMPT,send:plan([ask])+"\r"},
    {expect:"› 1. Snake",send:"\x1b[B\r"},
    {expect:"Answered · Pick a game → Pong.*Worked for .*› $",send:plan([ask,write("cancelled.txt","unexpected")])+"\r"},
    {expect:"› 1. Snake",send:"\x1b"},
    {expect:"Stopped.*› $",send:"/exit\r"},
  ]);
  assert.match(screen,/\[pty\] ok, exit status 0/);
  assert.equal(existsSync(join(s.work,"cancelled.txt")),false);
});

test("an approved shell turn shows activity, reply, then a separate timing line", opts, async (t) => {
  const s = await sandbox(t);
  s.env.KEEP_ANSI = "1";
  const output = await terminal(s, [
    { expect: PROMPT, send: plan([shell("printf ready | cat")]) + "\r" },
    { expect: "› 1. Allow once", send: "1\r" },
    { expect: "Ctrl\\+O for details.*› $", send: "/exit\r" },
  ]);
  assert.match(output, /\[pty\] ok, exit status 0/);
  assert.doesNotMatch(output, /cleanup_unknown|Could not confirm process-group cleanup/);
  // Dock writes restore the transcript cursor, append text, then save it.
  // Ignore cursor movement and composer redraws when checking blank lines.
  const transcript = [...output.matchAll(/\x1b8([\s\S]*?)\x1b7/g)]
    .map(match => match[1])
    .filter(write => !write.startsWith("\r\x1b[2K")) // transient spinner paints and erases
    .join("").replace(/\x1b\[[\d;?]*[A-Za-z]/g, "").replaceAll("\r", "");
  assert.match(transcript, /Ran 1 shell command · printf ready \| cat · allowed once\n\n● Resource fixture finished[^\n]*\n\n  Worked for \d+s · done [^\n]+ · Ctrl\+O for details/);
  assert.equal(transcript.split("Ran 1 shell command").length - 1, 1);
});

test("in a terminal: Ctrl-C stops a running turn, and twice at the prompt exits", opts, async (t) => {
  const s = await sandbox(t);
  const screen = await terminal(
    s,
    [
      { expect: PROMPT, send: plan([shell("sleep 30; echo late > late.txt")]) + "\r" },
      { expect: "\\$ sleep 30", send: CTRL_C, pause: 1 },
      { expect: "Stopped\\..*› $", send: CTRL_C },
      { expect: "Press Ctrl-C again to exit\\..*› $", send: CTRL_C },
    ],
    ["solo", "--approval-mode", "bypass-approvals"],
  );
  assert.match(screen, /\[pty\] ok, exit status 0/);
  assert.match(screen, /Stopping…/);
  assert.equal(existsSync(join(s.work, "late.txt")), false, "the command was killed");
});

test("in a terminal: Ctrl-C at an approval stops the turn without running the call", opts, async (t) => {
  const s = await sandbox(t);
  const screen = await terminal(s, [
    { expect: PROMPT, send: plan([write("never.txt", "x")]) + "\r" },
    { expect: "› 1. Allow once", send: CTRL_C },
    { expect: "Stopped\\..*› $", send: "/exit\r" },
  ]);
  assert.match(screen, /\[pty\] ok, exit status 0/);
  assert.equal(existsSync(join(s.work, "never.txt")), false);
});

test("in a terminal: what is typed while the agent works waits for the next prompt", opts, async (t) => {
  const s = await sandbox(t);
  const screen = await terminal(
    s,
    [
      { expect: PROMPT, send: plan([shell("sleep 2")]) + "\r" },
      { expect: "\\$ sleep 2", send: "/status", pause: 0.5 },
      { expect: "Worked for \\d+s.*› /status$", send: "\r", timeout: 30 },
      { expect: "Tokens.*\\s+› $", send: "/exit\r" },
    ],
    ["solo", "--approval-mode", "bypass-approvals"],
  );
  assert.match(screen, /\[pty\] ok, exit status 0/);
  assert.match(screen,/Tokens/, "the draft runs as a command after Enter");
});

test("Board opens in write or viewer mode and prints both links on request",opts,async t => {
  const s = await sandbox(t);
  const {writeFileSync,chmodSync} = await import("node:fs");
  execFileSync("git", ["init","-q",s.work]);
  execFileSync("git", ["-C",s.work,"-c","user.name=Fixture","-c","user.email=test@localhost","commit","--allow-empty","-qm","Base"]);
  const opener = join(s.root,process.platform === "darwin" ? "open" : "xdg-open");
  writeFileSync(opener, '#!/bin/sh\nprintf "%s\\n" "$1" >> "$OW_TEST_OPENED"\n');
  chmodSync(opener,0o700);
  s.env.PATH = s.root + ":" + s.env.PATH;
  s.env.OW_TEST_OPENED = join(s.root,"browser");
  const output = await terminal(s, [
    {expect:PROMPT,send:"my draft\x1bOQ"},
    {expect:"Private operator · Work board",send:"!"},
    {expect:"› my draft!$",send:"\u0015/bo"},
    {expect:"/board-links.*Tab fill",send:"\r"},
    {expect:"Private operator · Work board.*› $",send:"/board view-only\r"},
    {expect:"Viewer · Work board.*› $",send:"/board-links\r"},
    {expect:"Private operator · Lead chat.*› $",send:"/board links\r"},
    {expect:"Private operator · Lead chat.*› $",send:plan([call("work__create",{title:"Verify Snake score",criteria:"Check the score"})])+"\r"},
    {expect:"Worked for .*› $",send:"Inspect @score"},
    {expect:"choose ticket",send:"\t"},
    {expect:"› Inspect @work-1 $",send:"\u0015/exit\r"},
  ],["--board","--approval-mode","bypass-approvals"]);
  assert.ok(output.includes("[pty] ok, exit status 0"),output.split("[pty]").at(-1));
  assert.equal(output.match(/Private operator · Lead chat  http:/g)?.length,2);
  const launches = readFileSync(s.env.OW_TEST_OPENED,"utf8").trim().split("\n");
  assert.equal(launches.length,3);
  const viewer=launches.find(address=>new URL(address).hash==="#work");
  const operator=launches.find(address=>new URLSearchParams(new URL(address).hash.slice(1)).get("view")==="work");
  assert.ok(viewer && operator,"Expected a viewer and an operator launch: "+launches.map(u=>new URL(u).hash.replace(/write=[^&]+/,"write=<private>")).join(", "));
  const key = new URLSearchParams(new URL(operator).hash.slice(1)).get("write");
  assert.ok(key && output.includes("#write="+key+"&view=lead"));
  const project = join(s.home,"projects",readdirSync(join(s.home,"projects"))[0]);
  for (const file of readdirSync(project).filter(f=>/^(work-board-|trace-)/.test(f)))
    assert.equal(readFileSync(join(project,file),"utf8").includes(key),false);
});

test("consecutive slash commands are separated by one empty transcript line",opts,async t => {
  const s = await sandbox(t);
  s.env.KEEP_ANSI = "1";
  const output = await terminal(s, [
    {expect:PROMPT,send:"/usage\r"},
    {expect:"Session tokens.*› $",send:"/status\r"},
    {expect:"Session   not started yet.*› $",send:"/exit\r"},
  ]);
  assert.match(output,/\[pty\] ok, exit status 0/);
  const transcript = [...output.matchAll(/\x1b8((?:[^\x1b]|\x1b\[[\d;]*m)*)\x1b7/g)].map(m=>m[1]).join("")
    .replace(/\x1b\[[\d;?]*[A-Za-z]/g,"").replaceAll("\r","");
  assert.match(transcript,/Session tokens[^\n]*\n\n You +\/status/);
});

test("tmux keeps both Lead replies visible after resizing a detached session", {
  skip:skipWithoutHost || (process.platform==="win32" && "Needs tmux"),timeout:90000,
},async t=>{
  try { execFileSync("tmux",["-V"]); }
  catch { return t.skip("Needs tmux"); }
  const s=await sandbox(t);
  // Check the rendered pane. Raw PTY bytes still contain replies overwritten by the dock.
  const socket="ow-resize-"+randomUUID();
  const tmux=(...args)=>execFileSync("tmux",["-L",socket,"-f","/dev/null",...args],
    {cwd:s.work,env:s.env,encoding:"utf8",stdio:["ignore","pipe","pipe"]});
  tmux("new-session","-d","-x","120","-y","36","-s","chat",process.execPath,CLI,"team");
  t.after(()=>{try{tmux("kill-server");}catch{/* Server already stopped. */}});
  const pane=()=>tmux("capture-pane","-p","-t","chat");
  await until(()=>pane().includes("Shift+Tab to switch"));
  tmux("resize-window","-t","chat","-x","132","-y","34");
  await until(()=>tmux("display-message","-p","-t","chat","#{scroll_region_lower}").trim()==="29");
  const send=message=>{
    tmux("send-keys","-t","chat","-l",message);
    tmux("send-keys","-t","chat","Enter");
  };
  for (let i=1;i<=2;i++) {
    send(plan([]));
    if(i===1){
      const working=await until(()=>{const text=pane();return text.includes("Working ·") && text;});
      assert.match(working,/TEST_RESOURCE_GRANTS [^\n]*\n\n\S Working · [^\n]+\n\n─+\n›/);
    }
    await until(()=>(pane().match(/Worked for/g)??[]).length===i,30000);
  }
  const rendered=pane();
  assert.equal(rendered.match(/Resource fixture finished/g)?.length,2);
  assert.equal(rendered.match(/TEST_RESOURCE_GRANTS/g)?.length,2);
  assert.doesNotMatch(rendered,/@ tickets|\/ commands/);
  assert.match(rendered.trimEnd().split("\n").at(-1),/Approve for me · Shift\+Tab to switch · Lead .*F2 Board/);
  send("/exit");
});

test("command picker selects usage and releases the draft on Escape", opts, async (t) => {
  const s = await sandbox(t);
  const screen = await terminal(s, [
    { expect: PROMPT, send: "/" },
    { expect: "Tab fill", send: "\u001b[B\t\r" },
    { expect: "Session tokens · 0 in · 0 out.*› $", send: "/sta" },
    { expect: "Tab fill.*› /sta$", send: "\u001b" },
    { expect: "Ask me.*› /sta$", send: "tus\r" },
    { expect: "Session   not started yet.*› $", send: "/exit\r" },
  ]);
  assert.match(screen, /\[pty\] ok, exit status 0/);
});

test("terminal settings accepts arrow keys and persists an edited workspace default",opts,async t=>{
  const s=await sandbox(t);
  execFileSync("git",["init","-q",s.work]);
  execFileSync("git",["-C",s.work,"-c","user.name=Fixture","-c","user.email=test@localhost","commit","--allow-empty","-qm","Base"]);
  const output=await terminal(s,[
    {expect:PROMPT,send:"/settings\r"},
    {expect:"Esc back",send:"\x1b[B\x1b[B\r"},
    {expect:"Procedure settings.*Esc back",send:"6"},
    {expect:"Workspace default · yes.*Esc back",send:"7"},
    {expect:"Saved procedure.*› $",send:"/exit\r"},
  ],["--board"]);
  assert.match(output,/\[pty\] ok, exit status 0/);
  assert.match(output,/Mode 3 · GitHub branches/);
  assert.match(output,/Saved procedure/);
});

test("a busy Board Lead accepts terminal steering and preserves a draft across approval",opts,async t=>{
  const s=await sandbox(t);
  const git=(...args)=>execFileSync("git",["-C",s.work,...args]);
  git("init","-q");
  git("-c","user.name=Fixture","-c","user.email=fixture@localhost","commit","--allow-empty","-qm","Base");
  const output=await terminal(s,[
    {expect:PROMPT,send:plan([shell("sleep 4")])+"\r"},
    {expect:"\\$ sleep 4.*Esc to stop",send:"Focus on the score display\r"},
    {expect:"Guidance saved.*Worked for.*› $",send:"\x1b[Z".repeat(4)},
    {expect:"Ask me · Shift\\+Tab to switch",send:plan([write("result.txt","new")])+"\r"},
    {expect:"Enter to steer Lead",send:"keep this draft",pause:0},
    {expect:"› 1. Allow once",send:"3\r"},
    {expect:"Worked for.*› keep this draft$",send:"\u0015/exit\r"},
  ],["--board","--approval-mode","bypass-approvals"]);
  assert.match(output,/\[pty\] ok, exit status 0/);
  assert.match(output, /Switching to Ask me…/);
  assert.doesNotMatch(output, /An approval mode change is in progress/);
  assert.match(output, /Denied · Write result.txt/);
  assert.equal(existsSync(join(s.work,"result.txt")),false);
  const {readdirSync,readFileSync}=await import("node:fs");
  const projects=join(s.home,"projects"),state=join(projects,readdirSync(projects)[0]);
  const readState=prefix=>JSON.parse(readFileSync(join(state,readdirSync(state).find(f=>f.startsWith(prefix))),"utf8"));
  const guidance=readState("work-board-").agentMessages.filter(m=>m.text==="Focus on the score display");
  assert.deepEqual(guidance.map(m=>[m.source,m.delivery]),[["CLI","turn"]]);
  assert.equal(readState("trace-").turns.length,2,"steering did not start a separate turn");
});

test("Shift+Tab switches a running native Lead and leaves an open approval and draft intact",opts,async t=>{
  const s=await sandbox(t);
  const output=await terminal(s,[
    {expect:PROMPT,send:plan([shell("sleep 4"),write("pending.txt","new")])+"\r"},
    {expect:"\\$ sleep 4.*Esc to stop",send:"keep my draft"+"\x1b[Z".repeat(4),pause:0},
    {expect:"Ask me · Shift\\+Tab to switch · Enter to steer Lead",pause:0},
    {expect:"› 1. Allow once",send:"\x1b[Z"},
    {expect:"Approve for me · Shift\\+Tab to switch for future calls",send:"3\r"},
    {expect:"Worked for.*› keep my draft$",send:"\u0015/status\r"},
    {expect:"Approvals +Approve for me",send:"/exit\r"},
  ],["team","--approval-mode","bypass-approvals"]);
  assert.match(output,/\[pty\] ok, exit status 0/);
  assert.doesNotMatch(output,/approval mode change is in progress|Finish the active Lead turn/);
  assert.match(output,/Denied · Write pending.txt/);
  assert.equal(existsSync(join(s.work,"pending.txt")),false);
  const resumed=await terminal(s,[
    {expect:"Approve for me · Shift\\+Tab to switch",send:"/exit\r"},
  ],["team"]);
  assert.match(resumed,/\[pty\] ok, exit status 0/);
});

test("worker roster cycles only the selected worker and Enter shows its activity",opts,async t=>{
  const s=await sandbox(t);
  const output=await terminal(s,[
    {expect:PROMPT,send:"/worker\r"},
    {expect:"implementer-1.*Idle.*Approve for me.*Tab cycle approval",send:"\t"},
    {expect:"implementer-1 · Ask me · Applies to future calls",send:"\r"},
    {expect:"Approvals changed to Ask me.*› $",send:"/worker implementer-1 approvals auto\r"},
    {expect:"implementer-1 · Approve for me.*› $",send:"/exit\r"},
  ],["team"]);
  assert.match(output,/implementer-2 +— +Idle +Approve for me/);
  assert.deepEqual(readdirSync(s.work),[]);
});

test("worker roster adds and duplicates with the reviewer default and keeps selection",opts,async t=>{
  const s=await sandbox(t);
  // Always exercise the runtime picker, even on CI hosts without a vendor CLI.
  writeFileSync(join(s.root, "agy"), "#!/bin/sh\nexit 1\n", {mode:0o700});
  s.env.PATH = s.root + delimiter + s.env.PATH;
  const output=await terminal(s,[
    {expect:PROMPT,send:"/worker\r"},
    {expect:"D duplicate",send:"\x1b[A"},
    {expect:"Enter add worker",send:"\r"},
    {expect:"Choose a role.*Implementer",send:"1"},
    {expect:"Choose a runtime.*OpenWorker.*agy",send:"1"},
    {expect:"Use role default",send:"1"},
    {expect:"Name › implementer-4",send:"\r"},
    {expect:"› implementer-4 +— +Idle +Approve for me",send:"\t"},
    {expect:"implementer-4 · Ask me",send:"d"},
    {expect:"Duplicate implementer-4.*Name › implementer-5",send:"\r"},
    {expect:"implementer-4 +— +Idle +Ask me.*› implementer-5 +— +Idle +Approve for me",send:"d"},
    {expect:"Name › implementer-6",send:"\x1b"},
    {expect:"› implementer-5 +— +Idle +Approve for me",send:"\r"},
    {expect:"implementer-5.*0 assignments.*› $",send:"/exit\r"},
  ],["team"]);
  assert.match(output,/\[pty\] ok, exit status 0/);
  assert.deepEqual(readdirSync(s.work),[]);
});

test("scheduler: a terminal reply resolves the displayed ticket question and wakes the Lead",opts,async t=>{
  const s=await sandbox(t);
  execFileSync("git",["init","-q",s.work]);
  execFileSync("git",["-C",s.work,"-c","user.name=Fixture","-c","user.email=test@localhost","commit","--allow-empty","-qm","Base"]);
  const prompt=plan([call("work__create",{title:"Build me a scheduler app",criteria:"Weekly view"}),
    call("work__request_input",{id:"work-1",revision:1,kind:"question",prompt:"What kind of scheduler?",choices:["Calendar","Booking","Something else — Describe the workflow"]})]);
  const screen=await terminal(s,[
    {expect:PROMPT,send:prompt+"\r"},
    {expect:"Esc Answer later.*1. Calendar",send:"\x1b",timeout:30},
    {expect:"1 pending · /answer work-1",send:"/answer work-1\r"},
    {expect:"Esc Answer later.*1. Calendar",send:"\x1b[B\x1b[A\r"},
    // The scripted provider asks its standard example question on every
    // non-scripted turn. Reaching it proves the Board woke the Lead.
    {expect:"Answered .*work-1.*Hello ExampleApp",send:"\x1b",timeout:30},
    {expect:PROMPT,send:"/exit\r",timeout:30},
  ],["--board","--approval-mode","bypass-approvals"]);
  assert.match(screen.slice(-1600),/\[pty\] ok/);
  assert.match(screen,/1\. Calendar/);
  assert.match(screen,/3\. Something else/);
  assert.doesNotMatch(screen,/4\. Type your answer/);
  const root=join(s.home,"projects",readdirSync(join(s.home,"projects"))[0]);
  const board=JSON.parse(readFileSync(join(root,readdirSync(root).find(f=>f.startsWith("work-board-")))));
  assert.equal(board.items[0].humanHistory[0].note,"Calendar");
});

test("Esc closes a command menu first and live commands never steer the running turn",opts,async t=>{
  const s=await sandbox(t);
  const output=await terminal(s,[
    {expect:PROMPT,send:plan([shell("sleep 30; echo late > late.txt")])+"\r"},
    {expect:"\\$ sleep 30.*Esc to stop",send:"/st"},
    {expect:"Tab fill",send:"\x1b"},
    {expect:"Enter to queue a message · Esc to stop",send:"atus\r"},
    {expect:"Session +.*Approvals",send:"/usage\r"},
    {expect:"Session tokens",send:"/new\r"},
    {expect:"not queued",send:"\x1b"},
    {expect:"Stopped\\..*› $",send:"/exit\r"},
  ],["solo","--approval-mode","bypass-approvals"]);
  assert.match(output.slice(-1400),/\[pty\] ok, exit status 0/);
  assert.equal(existsSync(join(s.work,"late.txt")),false);
});
