use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::Write,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Log {
    bytes: Vec<u8>,
    dropped: u64,
}
impl Log {
    fn push(&mut self, chunk: &[u8]) {
        self.bytes.extend_from_slice(chunk);
        if self.bytes.len() > 24000 {
            let n = self.bytes.len() - 24000;
            self.bytes.drain(..n);
            self.dropped += n as u64;
        }
    }
}
const MAX_LOG_BYTES: usize = 512 * 1024;

struct FileLog {
    path: String,
    file: std::fs::File,
    remaining: usize,
    truncated: bool,
    failed: bool,
}
impl FileLog {
    fn create(root: &Path, id: &str) -> Result<Self> {
        let path = format!(".openworker-{id}.log");
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options
            .open(root.join(&path))
            .context("Create process log")?;
        Ok(Self {
            path,
            file,
            remaining: MAX_LOG_BYTES,
            truncated: false,
            failed: false,
        })
    }

    fn write(&mut self, chunk: &[u8]) {
        if self.failed {
            return;
        }
        let count = chunk.len().min(self.remaining);
        self.truncated |= count < chunk.len();
        self.remaining -= count;
        self.failed = self.file.write_all(&chunk[..count]).is_err();
    }
}

async fn drain(
    mut stream: impl AsyncRead + Unpin,
    tail: Arc<Mutex<Log>>,
    file: Option<Arc<Mutex<FileLog>>>,
) {
    let mut chunk = [0; 4096];
    while let Ok(n) = stream.read(&mut chunk).await {
        if n == 0 {
            break;
        }
        tail.lock().unwrap().push(&chunk[..n]);
        if let Some(file) = &file {
            file.lock().unwrap().write(&chunk[..n]);
        }
    }
}

struct Status {
    state: &'static str,
    exit_code: Option<i32>,
}
struct Process {
    status: Arc<Mutex<Status>>,
    stdout: Arc<Mutex<Log>>,
    stderr: Arc<Mutex<Log>>,
    file: Option<Arc<Mutex<FileLog>>>,
    stop: CancellationToken,
    task: tokio::task::JoinHandle<()>,
}
#[derive(Default)]
pub(super) struct Processes {
    entries: BTreeMap<String, Process>,
    #[cfg(target_os = "linux")]
    reap_groups: bool,
}
impl Drop for Processes {
    fn drop(&mut self) {
        for p in self.entries.values() {
            p.stop.cancel();
        }
    }
}
impl Processes {
    // Only the dedicated sandbox manager may change this process-wide setting;
    // embedding the SDK must not alter the application's child-reaping policy.
    #[cfg(target_os = "linux")]
    pub fn for_manager() -> Result<Self> {
        ensure!(
            unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } == 0,
            "Cannot establish sandbox process ownership: {}",
            std::io::Error::last_os_error()
        );
        Ok(Self {
            entries: BTreeMap::new(),
            reap_groups: true,
        })
    }
    #[cfg(target_os = "linux")]
    pub fn active(&self) -> bool {
        self.entries.values().any(|p| !p.task.is_finished())
    }
    pub async fn call(&mut self, root: &Path, name: &str, args: &Value) -> Result<Value> {
        self.call_as(root, name, args, None).await
    }
    pub async fn call_as(
        &mut self,
        root: &Path,
        name: &str,
        args: &Value,
        launch_id: Option<&str>,
    ) -> Result<Value> {
        self.call_as_with_git(root, name, args, launch_id, None)
            .await
    }
    pub async fn call_as_with_git(
        &mut self,
        root: &Path,
        name: &str,
        args: &Value,
        launch_id: Option<&str>,
        git: Option<&super::openshell_git::Environment>,
    ) -> Result<Value> {
        if matches!(name, "run_shell" | "process_start") {
            let id = self.start(root, args, name == "run_shell", launch_id, git)?;
            if name == "run_shell" {
                let wait = args["yield_ms"].as_u64().unwrap_or(1000);
                let p = self.entries.get_mut(&id).unwrap();
                let _ = tokio::time::timeout(Duration::from_millis(wait), &mut p.task).await;
            }
            return self.snapshot(&id, true);
        }
        let id = args["process_id"].as_str().context("process_id required")?;
        ensure!(
            self.entries.contains_key(id),
            "Unknown process: handles belong to this runner/session and do not survive restart"
        );
        if name == "process_stop" {
            let p = self.entries.get_mut(id).unwrap();
            p.stop.cancel();
            if !p.task.is_finished() {
                let _ = tokio::time::timeout(Duration::from_secs(3), &mut p.task).await;
            }
        }
        self.snapshot(id, name == "process_logs")
    }
    fn snapshot(&self, id: &str, logs: bool) -> Result<Value> {
        let p = self.entries.get(id).context("Unknown process")?;
        let status = p.status.lock().unwrap();
        let mut v = json!({"process_id":id,"status":status.state,"exit_code":status.exit_code});
        if status.state == "cleanup_unknown" {
            v["isError"] = json!(true);
            v["code"] = json!("process_outcome_unknown");
            v["message"] = json!("Could not confirm process-group cleanup. Inspect the original handle and environment; do not repeat a launch.");
        }
        if let Some(file) = &p.file {
            let file = file.lock().unwrap();
            v["log_file"] = json!(file.path);
            v["log_file_truncated"] = json!(file.truncated);
            v["log_file_write_failed"] = json!(file.failed);
        }
        if logs {
            for (key, log) in [("stdout", &p.stdout), ("stderr", &p.stderr)] {
                let log = log.lock().unwrap();
                // JSON escaping can multiply byte size; keep the wire response bounded.
                let text = String::from_utf8_lossy(&log.bytes);
                let mut tail: String = text.chars().rev().take(4000).collect();
                tail = tail.chars().rev().collect();
                v[key] = json!(tail);
                v[format!("{key}_truncated")] = json!(log.dropped > 0 || tail.len() < text.len());
            }
        }
        Ok(v)
    }
    pub async fn shutdown(&mut self) {
        for p in self.entries.values() {
            p.stop.cancel();
        }
        for p in self.entries.values_mut() {
            if !p.task.is_finished() {
                let _ = tokio::time::timeout(Duration::from_secs(3), &mut p.task).await;
            }
        }
    }
    pub(super) fn check_stopped(&self) -> Result<()> {
        ensure!(
            self.entries.values().all(|process| {
                !matches!(
                    process.status.lock().unwrap().state,
                    "running" | "cleanup_unknown"
                )
            }),
            "Could not confirm sandbox-owned process cleanup"
        );
        Ok(())
    }
    fn start(
        &mut self,
        root: &Path,
        args: &Value,
        foreground: bool,
        launch_id: Option<&str>,
        git: Option<&super::openshell_git::Environment>,
    ) -> Result<String> {
        let command = crate::runner::bounded_text(args, "command", 16000)?;
        ensure!(!command.trim().is_empty(), "Nonempty command required");
        ensure!(
            self.entries
                .values()
                .filter(|p| !p.task.is_finished())
                .count()
                < 8,
            "Session process capacity reached (8)"
        );
        if self.entries.len() >= 64 {
            if let Some(id) = self
                .entries
                .iter()
                .find(|(_, p)| p.task.is_finished())
                .map(|(id, _)| id.clone())
            {
                self.entries.remove(&id);
            }
        }
        let timeout =
            args["timeout_seconds"]
                .as_u64()
                .unwrap_or(if foreground { 60 } else { 3600 });
        ensure!(
            (1..=86400).contains(&timeout),
            "timeout_seconds must be 1..86400"
        );
        let id = launch_id
            .map(str::to_owned)
            .unwrap_or_else(|| crate::id("process"));
        ensure!(
            !self.entries.contains_key(&id),
            "Launch identity already used; inspect its status, do not replay"
        );
        let file = args["log_file"]
            .as_bool()
            .unwrap_or(false)
            .then(|| FileLog::create(root, &id))
            .transpose()?
            .map(|file| Arc::new(Mutex::new(file)));
        let launched = self.spawn(root, command, git);
        let (out_stream, err_stream, process) = match launched {
            Ok(launched) => launched,
            Err(error) => {
                if let Some(file) = file {
                    let path = root.join(&file.lock().unwrap().path);
                    drop(file);
                    let _ = std::fs::remove_file(path);
                }
                return Err(error);
            }
        };
        let stdout = Arc::new(Mutex::new(Log::default()));
        let stderr = Arc::new(Mutex::new(Log::default()));
        let out = tokio::spawn(drain(out_stream, stdout.clone(), file.clone()));
        let err = tokio::spawn(drain(err_stream, stderr.clone(), file.clone()));
        let stop = CancellationToken::new();
        let cancel = stop.clone();
        let status = Arc::new(Mutex::new(Status {
            state: "running",
            exit_code: None,
        }));
        let state = status.clone();
        let task = tokio::spawn(async move {
            let (reason, exit, cleaned) = process.finish(cancel, timeout).await;
            let mut out = out;
            let mut err = err;
            if tokio::time::timeout(Duration::from_secs(1), &mut out)
                .await
                .is_err()
            {
                out.abort();
            }
            if tokio::time::timeout(Duration::from_secs(1), &mut err)
                .await
                .is_err()
            {
                err.abort();
            }
            *state.lock().unwrap() = Status {
                state: if cleaned { reason } else { "cleanup_unknown" },
                exit_code: exit,
            };
        });
        self.entries.insert(
            id.clone(),
            Process {
                status,
                stdout,
                stderr,
                file,
                stop,
                task,
            },
        );
        Ok(id)
    }
    #[cfg(unix)]
    fn spawn(
        &self,
        root: &Path,
        command: &str,
        git: Option<&super::openshell_git::Environment>,
    ) -> Result<(
        tokio::process::ChildStdout,
        tokio::process::ChildStderr,
        OwnedProcess,
    )> {
        use std::process::Stdio;
        #[cfg(target_os = "linux")]
        let reap = self.reap_groups;
        #[cfg(target_os = "macos")]
        let path = std::env::var_os("PATH")
            .unwrap_or_else(|| "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin".into());
        #[cfg(not(target_os = "macos"))]
        let path = "/usr/local/bin:/usr/bin:/bin";
        let mut cmd = tokio::process::Command::new("/bin/sh");
        cmd.args(["-c", command])
            .current_dir(root)
            .env_clear()
            .env("PATH", path)
            .env("HOME", "/tmp")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .process_group(0);
        // Only sandbox proxy/CA plumbing; never inherit model keys from the host.
        for key in super::PROXY_ENV {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        #[cfg(target_os = "linux")]
        if let Some(git) = git {
            git.apply(&mut cmd)?;
        }
        #[cfg(not(target_os = "linux"))]
        ensure!(git.is_none(), "OpenShell Git execution requires Linux");
        let mut child = cmd.spawn()?;
        let group = Group {
            leader: child.id().context("Missing child PID")?,
            #[cfg(target_os = "linux")]
            reap,
            complete: false,
        };

        let out = child.stdout.take().context("Missing child stdout")?;
        let err = child.stderr.take().context("Missing child stderr")?;
        Ok((out, err, OwnedProcess { group, child }))
    }

    #[cfg(windows)]
    fn spawn(
        &self,
        root: &Path,
        command: &str,
        _git: Option<&super::openshell_git::Environment>,
    ) -> Result<(tokio::fs::File, tokio::fs::File, OwnedProcess)> {
        let path = std::env::var_os("PATH");
        let (job, child, out, err) =
            crate::platform::windows::spawn_shell(root, command, path.as_deref())?;
        Ok((
            tokio::fs::File::from_std(out),
            tokio::fs::File::from_std(err),
            OwnedProcess { job, child },
        ))
    }
}

#[cfg(unix)]
struct OwnedProcess {
    // Drop the process group before the child that reserves its ID.
    group: Group,
    child: tokio::process::Child,
}

#[cfg(windows)]
struct OwnedProcess {
    job: crate::platform::windows::Job,
    child: crate::platform::windows::Handle,
}

impl OwnedProcess {
    async fn finish(
        mut self,
        cancel: CancellationToken,
        timeout: u64,
    ) -> (&'static str, Option<i32>, bool) {
        let reason = tokio::select! { biased;
            _ = cancel.cancelled() => "stopped",
            _ = tokio::time::sleep(Duration::from_secs(timeout)) => "timed_out",
            result = self.exited() => match result {
                Ok(()) => "exited",
                Err(_) => "failed",
            },
        };
        let (exit, cleaned) = self.cleanup().await;
        (reason, exit, cleaned)
    }

    #[cfg(unix)]
    async fn exited(&self) -> Result<()> {
        exited_without_reaping(self.group.leader).await
    }

    #[cfg(windows)]
    async fn exited(&self) -> Result<()> {
        while !self.child.exited()? {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        Ok(())
    }

    #[cfg(unix)]
    async fn cleanup(&mut self) -> (Option<i32>, bool) {
        // Keep the root unreaped until all signalling (including the fallback)
        // finishes, so it continues to reserve the process-group ID.
        let cleaned = self.group.terminate().await.is_ok();
        self.group.kill_if_incomplete();
        let waited = tokio::time::timeout(Duration::from_secs(1), self.child.wait()).await;
        let cleaned = cleaned && matches!(&waited, Ok(Ok(_)));
        let exit = waited.ok().and_then(Result::ok).and_then(|s| s.code());
        (exit, cleaned)
    }

    #[cfg(windows)]
    async fn cleanup(&mut self) -> (Option<i32>, bool) {
        let exit = self
            .child
            .exited()
            .ok()
            .filter(|exited| *exited)
            .and_then(|_| self.child.exit_code().ok())
            .map(|code| code as i32);
        let cleaned = async {
            self.job.terminate()?;
            tokio::time::timeout(Duration::from_secs(2), async {
                while self.job.active()? != 0 {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Ok::<_, anyhow::Error>(())
            })
            .await?
        }
        .await
        .is_ok();
        (exit, cleaned)
    }
}

#[cfg(unix)]
async fn exited_without_reaping(pid: u32) -> Result<()> {
    loop {
        if has_exited_without_reaping(pid)? {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
#[cfg(unix)]
fn has_exited_without_reaping(pid: u32) -> Result<bool> {
    let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
    let result = unsafe {
        libc::waitid(
            libc::P_PID,
            pid,
            info.as_mut_ptr(),
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        )
    };
    if result < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(unsafe { info.assume_init().si_pid() } == pid as i32)
}

#[cfg(target_os = "macos")]
fn only_exited_leader_remains(leader: u32) -> Result<bool> {
    // The unreaped child reserves the group ID and can no longer fork.
    // Two slots distinguish a lone zombie from a possibly truncated group.
    if !has_exited_without_reaping(leader)? {
        return Ok(false);
    }
    let mut members = [0i32; 2];
    let count = unsafe {
        libc::proc_listpgrppids(
            leader as i32,
            members.as_mut_ptr().cast(),
            std::mem::size_of_val(&members) as i32,
        )
    };
    Ok(count == 1 && members[0] == leader as i32)
}

#[cfg(unix)]
struct Group {
    leader: u32,
    #[cfg(target_os = "linux")]
    reap: bool,
    complete: bool,
}
#[cfg(unix)]
impl Group {
    async fn terminate(&mut self) -> Result<()> {
        let group = unsafe { libc::kill(-(self.leader as i32), libc::SIGKILL) };
        if group < 0 && std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH) {
            #[cfg(target_os = "macos")]
            {
                // Darwin returns EPERM when the only member is our zombie.
                ensure!(
                    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
                        && only_exited_leader_remains(self.leader)?,
                    "Group signalling denied; cleanup is unknown"
                );
            }
            #[cfg(not(any(target_os = "linux", target_os = "macos")))]
            anyhow::bail!("Group signalling denied; cleanup is unknown");
            #[cfg(target_os = "linux")]
            {
                ensure!(self.reap, "Group signalling denied; cleanup is unknown");
                // OpenShell may deny negative-PID signalling. The unreaped root is
                // our child; kill it by positive PID so descendants are adopted by
                // this dedicated subreaper. Never relax the sandbox policy.
                ensure!(
                    unsafe { libc::kill(self.leader as i32, libc::SIGKILL) } == 0,
                    "Could not stop owned root"
                );
            }
        }
        #[cfg(target_os = "linux")]
        if self.reap {
            tokio::time::timeout(Duration::from_secs(2), async {
                exited_without_reaping(self.leader).await?;
                loop {
                    let children = adopted_group_children(self.leader)?;
                    if children.is_empty() {
                        return anyhow::Ok(());
                    }
                    for pid in children {
                        // These are direct, unreaped children, not arbitrary PIDs
                        // from a stale process tree. Their IDs cannot be reused
                        // until WE reap them. The root still reserves the PGID.
                        ensure!(
                            unsafe { libc::kill(pid, libc::SIGKILL) } == 0,
                            "Could not stop adopted child"
                        );
                        let result =
                            unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) };
                        ensure!(result >= 0, "Could not reap adopted child");
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await??;
        }
        self.complete = true;
        Ok(())
    }
}
#[cfg(target_os = "linux")]
fn adopted_group_children(group: u32) -> Result<Vec<i32>> {
    let parent = unsafe { libc::getpid() };
    let mut children = vec![];
    for entry in std::fs::read_dir("/proc")? {
        let entry = entry?;
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|n| n.parse::<i32>().ok())
        else {
            continue;
        };
        if pid <= 0 || pid as u32 == group {
            continue;
        }
        let text = match std::fs::read_to_string(entry.path().join("stat")) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        let fields: Vec<_> = text
            .rsplit_once(')')
            .context("Invalid process stat")?
            .1
            .split_whitespace()
            .collect();
        if fields.get(1).and_then(|s| s.parse::<i32>().ok()) == Some(parent)
            && fields.get(2).and_then(|s| s.parse::<u32>().ok()) == Some(group)
        {
            children.push(pid);
        }
    }
    Ok(children)
}
#[cfg(unix)]
impl Drop for Group {
    fn drop(&mut self) {
        self.kill_if_incomplete();
    }
}

#[cfg(unix)]
impl Group {
    fn kill_if_incomplete(&mut self) {
        if !self.complete {
            // Unwind fallback only. Normal stop/expiry checks terminate() and
            // surfaces uncertainty; Drop alone is never evidence of cleanup.
            unsafe {
                libc::kill(-(self.leader as i32), libc::SIGKILL);
                libc::kill(self.leader as i32, libc::SIGKILL);
            }
            self.complete = true;
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod resilience_tests {
    use super::*;
    #[test]
    fn resilience_manager_reaps_owned_children_when_group_signals_are_denied() {
        const NAME: &str = "coding::processes::resilience_tests::resilience_manager_reaps_owned_children_when_group_signals_are_denied";
        if std::env::var("OW_RESILIENCE_GROUP_SIGNAL_CHILD").as_deref() != Ok("1") {
            // Seccomp and subreaper state stay inside this disposable test child.
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", NAME, "--nocapture"])
                .env("OW_RESILIENCE_GROUP_SIGNAL_CHILD", "1")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
            return;
        }
        // Reproduce OpenShell's negative-PID denial, retaining individual-child
        // signals. Current-thread Tokio keeps all tested calls under the filter.
        let instruction = |code, jt, jf, k| libc::sock_filter { code, jt, jf, k };
        let mut filter = [
            instruction(0x20, 0, 0, 0), // seccomp_data.nr
            instruction(0x15, 0, 3, libc::SYS_kill as u32),
            instruction(
                0x20,
                0,
                0,
                if cfg!(target_endian = "little") {
                    16
                } else {
                    20
                },
            ), // args[0] low word
            instruction(0x45, 0, 1, 0x8000_0000),
            instruction(0x06, 0, 0, 0x0005_0000 | libc::EPERM as u32),
            instruction(0x06, 0, 0, 0x7fff_0000),
        ];
        let program = libc::sock_fprog {
            len: filter.len() as u16,
            filter: filter.as_mut_ptr(),
        };
        unsafe {
            assert_eq!(libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), 0);
            assert_eq!(libc::prctl(libc::PR_SET_SECCOMP, 2, &program), 0);
        }
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let root = tempfile::tempdir().unwrap();
            let mut p = Processes::for_manager().unwrap();
            let exp = p.call(root.path(), "process_start", &json!({"command":"(sleep 2; echo orphan > orphan.txt) & wait","timeout_seconds":1})).await.unwrap();
            let sibling = p.call(root.path(), "process_start", &json!({"command":"printf healthy; sleep 30","timeout_seconds":30})).await.unwrap();
            let normal = p.call(root.path(), "process_start", &json!({"command":"(sleep 2; echo orphan > normal.txt) & exit 0","timeout_seconds":30})).await.unwrap();
            tokio::time::sleep(Duration::from_millis(2400)).await;
            assert!(!root.path().join("orphan.txt").exists());
            assert!(!root.path().join("normal.txt").exists());
            wait(&p, exp["process_id"].as_str().unwrap(), "timed_out").await;
            wait(&p, normal["process_id"].as_str().unwrap(), "exited").await;
            assert_eq!(p.snapshot(sibling["process_id"].as_str().unwrap(), false).unwrap()["status"], "running");
            p.shutdown().await;
            assert_eq!(p.snapshot(sibling["process_id"].as_str().unwrap(), false).unwrap()["status"], "stopped");
            // An embedded caller has not opted into process-wide adoption. A
            // denied group signal must be surfaced, even if the root is killed.
            let mut embedded = Processes::default();
            let uncertain = embedded.call(root.path(), "process_start", &json!({"command":"exec sleep 30","timeout_seconds":1})).await.unwrap();
            wait(&embedded, uncertain["process_id"].as_str().unwrap(), "cleanup_unknown").await;
            let state = embedded.snapshot(uncertain["process_id"].as_str().unwrap(), false).unwrap();
            assert_eq!(state["isError"], true);
            assert_eq!(state["code"], "process_outcome_unknown");
            assert_eq!(unsafe {libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG)}, -1, "No unreaped adopted children may remain");
            assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ECHILD));
        });
    }
    async fn wait(p: &Processes, id: &str, expected: &str) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if p.snapshot(id, false).unwrap()["status"] == expected {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn resilience_stopping_one_workspace_does_not_stop_the_other() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let mut one = Processes::default();
        let mut two = Processes::default();
        let args = json!({"command":"echo owned; sleep 30", "timeout_seconds":30});
        let x = one.call(a.path(), "process_start", &args).await.unwrap();
        let y = two.call(b.path(), "process_start", &args).await.unwrap();
        let xi = x["process_id"].as_str().unwrap();
        let yi = y["process_id"].as_str().unwrap();
        assert!(two
            .call(b.path(), "process_stop", &json!({"process_id":xi}))
            .await
            .is_err());
        one.shutdown().await;
        assert_eq!(one.snapshot(xi, false).unwrap()["status"], "stopped");
        assert_eq!(two.snapshot(yi, false).unwrap()["status"], "running");
        two.shutdown().await;
    }
    #[tokio::test]
    async fn resilience_deadline_kills_descendants_without_a_status_request() {
        let r = tempfile::tempdir().unwrap();
        let mut p = Processes::default();
        // The descendant tries to write after the parent timeout. Polling a
        // result is not what enforces the deadline.
        let x=p.call(r.path(),"process_start",&json!({"command":"(sleep 2; echo orphan > orphan.txt) & wait","timeout_seconds":1})).await.unwrap();
        tokio::time::sleep(Duration::from_millis(2400)).await;
        assert!(!r.path().join("orphan.txt").exists());
        wait(&p, x["process_id"].as_str().unwrap(), "timed_out").await;
        p.shutdown().await;
    }
    #[tokio::test]
    async fn resilience_shutdown_stops_group_and_retains_bounded_logs() {
        let r = tempfile::tempdir().unwrap();
        let mut p = Processes::default();
        let x=p.call(r.path(),"process_start",&json!({"command":"printf ready; (sleep 2; echo orphan > orphan.txt) & wait","timeout_seconds":30})).await.unwrap();
        let id = x["process_id"].as_str().unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while !p.snapshot(id, true).unwrap()["stdout"]
                .as_str()
                .unwrap()
                .contains("ready")
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        p.shutdown().await;
        assert_eq!(p.snapshot(id, true).unwrap()["status"], "stopped");
        assert_eq!(p.snapshot(id, true).unwrap()["stdout"], "ready");
        tokio::time::sleep(Duration::from_millis(2200)).await;
        assert!(!r.path().join("orphan.txt").exists());
    }
}
