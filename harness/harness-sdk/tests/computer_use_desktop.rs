//! Manual acceptance on a real Windows desktop, written as an application built
//! with this SDK would be. Ignored by default: it covers the primary display with
//! a harmless test window for about four minutes and sends real mouse and keyboard
//! input to it. It allows and denies the test window as a person would, pauses
//! input while a question waits, and answers one question late. No model is called: a stand-in on localhost
//! plays the model and records what the engine sent it.
//!
//! Build the test window first, then run this test alone:
//!   cargo build -p openworker-computer-tools --example fixture
//!   cargo test -p openworker-sdk --test computer_use_desktop -- --ignored --nocapture
//! Keep hands off the keyboard and mouse while it runs.
#![cfg(all(windows, feature = "computer-use"))]
use base64::{engine::general_purpose::STANDARD, Engine};
use openworker_sdk::{agents::*, Approvals, Credentials, Model, ModelProvider, RestartPolicy};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};

const TYPED: &str = "computer use works";

/// The full-screen test window from `computer-tools/examples/fixture.rs`.
struct Window {
    child: Child,
    stdin: ChildStdin,
    lines: mpsc::Receiver<String>,
}
impl Window {
    fn open(program: PathBuf) -> Self {
        assert!(
            program.exists(),
            "Build the test window first: cargo build -p openworker-computer-tools --example fixture ({})",
            program.display()
        );
        let mut child = Command::new(program)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (tx, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(|l| l.ok()) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let mut window = Self {
            child,
            stdin,
            lines,
        };
        let opened = window.line();
        assert!(opened["window"].as_u64().is_some(), "{opened}");
        window
    }
    fn line(&mut self) -> Value {
        let line = self
            .lines
            .recv_timeout(Duration::from_secs(10))
            .expect("the test window did not answer");
        serde_json::from_str(&line).unwrap()
    }
    fn ask(&mut self, command: &str) -> Value {
        writeln!(self.stdin, "{command}").unwrap();
        self.stdin.flush().unwrap();
        self.line()
    }
    /// Input goes to whatever window is in front, so nothing may be sent until
    /// the test window is confirmed to be that window.
    fn bring_to_front(&mut self) {
        for attempt in 0..20 {
            if self.ask("focus")["focused"] == true {
                return;
            }
            if attempt == 0 {
                eprintln!("Click once inside the test window to bring it to the front.");
            }
            std::thread::sleep(Duration::from_secs(1));
        }
        panic!("The test window never came to the front; nothing was sent");
    }
}
impl Drop for Window {
    fn drop(&mut self) {
        let _ = writeln!(self.stdin, "exit");
        let _ = self.stdin.flush();
        std::thread::sleep(Duration::from_millis(200));
        let _ = self.child.kill();
    }
}

/// What the engine sent to the model in one request.
#[derive(Clone, Debug)]
struct Seen {
    /// Text of the newest tool result in the request, if any.
    result: Option<String>,
    /// The screenshot attached to that result, as base64 JPEG.
    image: Option<String>,
    /// Whether any image at all was in the request.
    any_image: bool,
}

fn newest_result(request: &Value) -> (Option<String>, Option<String>) {
    let Some(item) = request["input"].as_array().and_then(|items| {
        items
            .iter()
            .rev()
            .find(|v| v["type"] == "function_call_output")
    }) else {
        return (None, None);
    };
    match &item["output"] {
        Value::String(text) => (Some(text.clone()), None),
        Value::Array(parts) => (
            parts
                .iter()
                .find_map(|p| p["text"].as_str().map(str::to_owned)),
            parts.iter().find_map(|p| {
                p["image_url"]
                    .as_str()
                    .and_then(|url| url.strip_prefix("data:image/jpeg;base64,"))
                    .map(str::to_owned)
            }),
        ),
        other => (Some(other.to_string()), None),
    }
}

fn observation(result: &str) -> (String, u64, u64) {
    let start = result
        .find("obs_")
        .expect("no observation in the tool result");
    let id = result[start..start + 36].to_owned();
    let parsed: Value = serde_json::from_str(result).unwrap_or(Value::Null);
    let side = |name: &str, fallback: u64| {
        parsed[name]
            .as_u64()
            .or_else(|| parsed["data"][name].as_u64())
            .unwrap_or(fallback)
    };
    (id, side("width", 1280), side("height", 720))
}

/// What the stand-in model does on its next request.
#[derive(Clone, Copy, Debug)]
enum Step {
    Observe,
    /// Click the middle of the newest screenshot.
    Click,
    Type(&'static str),
    Say(&'static str),
}
type Script = Arc<Mutex<VecDeque<Step>>>;

/// A stand-in model speaking the Responses format. Each request takes the next
/// step of the script; with none left it answers in text.
async fn stand_in_model() -> (
    String,
    Arc<Mutex<Vec<Seen>>>,
    Script,
    tokio::task::JoinHandle<()>,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::<Seen>::new()));
    let log = seen.clone();
    let script = Script::default();
    let steps = script.clone();
    let server = tokio::spawn(async move {
        for step in 0usize.. {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (mut raw, mut buffer) = (vec![], vec![0u8; 65536]);
            let end = loop {
                let n = socket.read(&mut buffer).await.unwrap();
                assert!(n > 0);
                raw.extend_from_slice(&buffer[..n]);
                if let Some(i) = raw.windows(4).position(|v| v == b"\r\n\r\n") {
                    break i + 4;
                }
            };
            let length: usize = String::from_utf8_lossy(&raw[..end])
                .lines()
                .find_map(|l| {
                    l.to_ascii_lowercase()
                        .strip_prefix("content-length:")
                        .map(|v| v.trim().parse().unwrap())
                })
                .unwrap();
            while raw.len() < end + length {
                let n = socket.read(&mut buffer).await.unwrap();
                assert!(n > 0);
                raw.extend_from_slice(&buffer[..n]);
            }
            let body = &raw[end..end + length];
            let request: Value = serde_json::from_slice(body).unwrap();
            let (result, image) = newest_result(&request);
            let any_image = String::from_utf8_lossy(body).contains("data:image/");
            eprintln!(
                "request {step}: image={} result={}",
                image.as_ref().map_or(0, String::len),
                result.as_deref().unwrap_or("-")
            );
            let tool = request["tools"]
                .as_array()
                .and_then(|tools| {
                    tools
                        .iter()
                        .filter_map(|t| t["name"].as_str())
                        .find(|name| name.contains("computer"))
                })
                .unwrap_or("computer__use")
                .to_owned();
            let call = |arguments: Value| json!([{"type":"function_call","call_id":format!("call-{step}"),"name":tool,"arguments":arguments.to_string()}]);
            let text = |words: &str| json!([{"type":"message","role":"assistant","content":[{"type":"output_text","text":words}]}]);
            let next = steps.lock().unwrap().pop_front();
            let output = match next {
                Some(Step::Observe) => call(json!({"action":"observe"})),
                Some(Step::Click) => {
                    let (id, width, height) = observation(result.as_deref().unwrap_or(""));
                    call(json!({"action":"click","observation_id":id,"x":width/2,"y":height/2}))
                }
                Some(Step::Type(words)) => {
                    let (id, _, _) = observation(result.as_deref().unwrap_or(""));
                    call(json!({"action":"type","observation_id":id,"text":words}))
                }
                Some(Step::Say(words)) => text(words),
                None => text("Hello."),
            };
            log.lock().unwrap().push(Seen {
                result,
                image,
                any_image,
            });
            let reply = format!(
                "data: {}\n\n",
                json!({"type":"response.completed","response":{"status":"completed","output":output,"usage":{"input_tokens":10,"output_tokens":4}}})
            );
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len()).as_bytes()).await.unwrap();
        }
    });
    (url, seen, script, server)
}

/// One turn of the stand-in model. Returns what the engine sent it in that turn.
async fn turn(
    session: &Session,
    seen: &Arc<Mutex<Vec<Seen>>>,
    script: &Script,
    steps: &[Step],
) -> Vec<Seen> {
    let from = seen.lock().unwrap().len();
    *script.lock().unwrap() = steps.iter().copied().collect();
    let run = session
        .send("Use the window.")
        .await
        .unwrap()
        .result()
        .await
        .unwrap();
    assert!(
        matches!(run.status, RunStatus::Completed),
        "{:?}",
        run.status
    );
    assert!(
        script.lock().unwrap().is_empty(),
        "the turn ended before the script did"
    );
    seen.lock().unwrap()[from..].to_vec()
}

/// The application's side of the question: waits until the agent asks to use a
/// program, as an application would before showing it to the person.
async fn asked(screen: &ComputerUse) -> ComputerAppRequest {
    for _ in 0..200 {
        let status = screen.status().await.unwrap();
        if let Some(request) = status.app_request {
            assert!(
                status.paused,
                "input is not paused while the question waits"
            );
            return request;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("the agent never asked to use a program");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "covers the primary display and sends real input for about four minutes; run by hand"]
async fn a_real_desktop_is_observed_clicked_typed_and_stopped() {
    let program = PathBuf::from(env!("CARGO_BIN_EXE_openworker-harness"));
    let fixture = program.parent().unwrap().join("examples/fixture.exe");
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let out = std::env::var_os("OPENWORKER_DESKTOP_TEST_OUT").map(PathBuf::from);

    // The engine exactly as the TypeScript SDK and the Agent Teams CLI start it.
    let (url, seen, script, model) = stand_in_model().await;
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(&program)
        .session_dir(root.join("sessions"))
        .scratch_dir(root.join("scratch"))
        .sandbox(Sandbox::Off)
        .managed(program.clone(), RestartPolicy::default())
        .await
        .unwrap();
    assert_eq!(
        h.client().info()["capabilities"]["computer_use"],
        json!({"tool":"computer.use","platform":"windows"})
    );
    h.set_model_provider(
        ModelProvider::responses("Fixture")
            .base_url(url)
            .credentials(Credentials::secure("synthetic-fixture-key").memory_only()),
    )
    .await
    .unwrap();
    let agent = h
        .create_agent(
            Agent::new("desk")
                .instructions("Use the screen when allowed.")
                .tool("computer.use")
                .memory(false)
                .planning(false)
                .scheduling(false)
                // Every tool call waits for a person. Nobody answers in this test, so
                // it completes only because the grant below stands in for the answer.
                .approvals(Approvals::Always)
                .default_model(Model::new("Fixture", "fixture")),
        )
        .await
        .unwrap();
    let session = agent.new_session().await.unwrap();
    let screen = session.computer_use();
    let grant = ComputerAccess::control().duration(Duration::from_secs(120));
    let result = |seen: &Seen| seen.result.clone().unwrap_or_default();

    let mut window = Window::open(fixture);
    window.bring_to_front();
    assert_eq!(window.ask("read")["text"], "");

    // 1. The first click on a program asks the person. Nothing reaches the window
    //    until they allow it, and the agent has to look again before it acts.
    let granted = screen.enable(grant).await.unwrap();
    assert!(
        granted.enabled && granted.input && granted.apps.is_empty(),
        "{granted:?}"
    );
    assert!((110..=120).contains(&granted.seconds_left.unwrap()));
    let person = {
        let screen = session.computer_use();
        tokio::spawn(async move {
            let request = asked(&screen).await;
            screen.answer_app(&request.app, true).await.unwrap();
            request
        })
    };
    let steps = turn(
        &session,
        &seen,
        &script,
        &[
            Step::Observe,
            Step::Click,
            Step::Observe,
            Step::Click,
            Step::Observe,
            Step::Type(TYPED),
            Step::Observe,
            Step::Say("Typed the sentence."),
        ],
    )
    .await;
    let request = person.await.unwrap();
    eprintln!("asked for: {request:?}");
    assert!(
        request.name.eq_ignore_ascii_case("fixture.exe"),
        "{request:?}"
    );
    assert!(
        request.app.ends_with("\\examples\\fixture.exe")
            && request.app == request.app.to_lowercase(),
        "{request:?}"
    );
    assert_eq!(steps.len(), 8, "model requests in the first turn");
    assert!(
        !steps[0].any_image,
        "no screenshot before the first observe"
    );
    let allowed = result(&steps[2]);
    assert!(
        allowed.contains("app_allowed") && allowed.contains("\"input_dispatched\":false"),
        "{allowed}"
    );
    // The path stays with the application: the model is given the file name only.
    assert!(
        !allowed.to_lowercase().contains("\\examples\\"),
        "{allowed}"
    );
    for (index, name) in [
        (1, "before"),
        (3, "after-allow"),
        (5, "after-click"),
        (7, "after-typing"),
    ] {
        let image = steps[index]
            .image
            .as_ref()
            .unwrap_or_else(|| panic!("request {index} carried no screenshot"));
        let jpeg = STANDARD.decode(image).unwrap();
        assert_eq!(
            &jpeg[..3],
            [0xFF, 0xD8, 0xFF],
            "request {index} is not a JPEG"
        );
        if let Some(out) = &out {
            std::fs::create_dir_all(out).unwrap();
            std::fs::write(out.join(format!("{name}.jpg")), jpeg).unwrap();
        }
    }
    for index in [4, 6] {
        let sent = result(&steps[index]);
        assert!(
            sent.contains("\"input_dispatched\":true"),
            "request {index}: {sent}"
        );
    }
    assert_eq!(window.ask("read")["text"], TYPED, "the window's own text");

    // 2. Access that was used ends with the turn, and the stored screenshot is
    //    not sent again once it has ended.
    let off = screen.status().await.unwrap();
    assert!(!off.enabled && !off.input && off.apps.is_empty(), "{off:?}");
    assert_eq!(off.off_reason.as_deref(), Some("task_finished"));
    let later = turn(&session, &seen, &script, &[Step::Say("Hello.")]).await;
    assert!(
        !later[0].any_image,
        "a screenshot was sent after access ended"
    );

    // 3. A new grant knows nothing of the old answer. This time the person says
    //    no: nothing is typed, and the agent is not asked about it again.
    window.bring_to_front();
    assert!(screen.enable(grant).await.unwrap().apps.is_empty());
    let person = {
        let screen = session.computer_use();
        tokio::spawn(async move {
            let request = asked(&screen).await;
            screen.answer_app(&request.app, false).await.unwrap();
        })
    };
    let steps = turn(
        &session,
        &seen,
        &script,
        &[
            Step::Observe,
            Step::Type("denied"),
            Step::Observe,
            Step::Type("denied"),
            Step::Say("Refused."),
        ],
    )
    .await;
    person.await.unwrap();
    for index in [2, 4] {
        let refused = result(&steps[index]);
        assert!(
            refused.contains("app_denied") && !refused.contains("\"input_dispatched\":true"),
            "request {index}: {refused}"
        );
    }
    assert_eq!(
        window.ask("read")["text"],
        TYPED,
        "a denied program was typed into"
    );

    // 4. A program the person allowed earlier comes with the grant: no question.
    //    While the application asks the person something else, an input call
    //    waits for that to end. It types nothing itself: the model looks again.
    let apps = [request.app.clone()];
    window.bring_to_front();
    let with = screen.enable_with_apps(grant, &apps).await.unwrap();
    assert_eq!(with.apps, apps);
    screen.pause().await.unwrap();
    let person = {
        let screen = session.computer_use();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(8)).await;
            assert!(screen.status().await.unwrap().paused);
            screen.resume().await.unwrap();
        })
    };
    let began = std::time::Instant::now();
    let steps = turn(
        &session,
        &seen,
        &script,
        &[Step::Observe, Step::Type(" no"), Step::Say("Waiting.")],
    )
    .await;
    person.await.unwrap();
    assert!(
        began.elapsed() >= Duration::from_secs(8),
        "the call did not wait"
    );
    assert!(
        steps[1].image.is_some(),
        "looking is still allowed while paused"
    );
    let paused = result(&steps[2]);
    assert!(
        paused.contains("\"input_dispatched\":false") && !paused.contains("waiting_for_person"),
        "{paused}"
    );
    assert_eq!(
        window.ask("read")["text"],
        TYPED,
        "typed while a question was waiting"
    );
    window.bring_to_front();
    assert!(!screen.enable_with_apps(grant, &apps).await.unwrap().paused);
    let steps = turn(
        &session,
        &seen,
        &script,
        &[
            Step::Observe,
            Step::Type(" again"),
            Step::Observe,
            Step::Say("Done."),
        ],
    )
    .await;
    assert!(
        result(&steps[2]).contains("\"input_dispatched\":true"),
        "{}",
        result(&steps[2])
    );
    assert!(screen.status().await.unwrap().app_request.is_none());
    assert_eq!(window.ask("read")["text"], format!("{TYPED} again"));

    // 5. A question the person answers late: the call waits for them, past the
    //    75 seconds the engine gives other tools, and the same turn goes on.
    window.bring_to_front();
    assert!(screen.enable(grant).await.unwrap().enabled);
    let person = {
        let screen = session.computer_use();
        let app = request.app.clone();
        tokio::spawn(async move {
            let late = asked(&screen).await;
            assert_eq!(late.app, app);
            tokio::time::sleep(Duration::from_secs(80)).await;
            let open = screen.status().await.unwrap();
            assert!(open.enabled && open.paused, "{open:?}");
            screen.answer_app(&late.app, true).await.unwrap();
        })
    };
    let began = std::time::Instant::now();
    let steps = turn(
        &session,
        &seen,
        &script,
        &[
            Step::Observe,
            Step::Type("?"),
            Step::Observe,
            Step::Type("!"),
            Step::Say("Done."),
        ],
    )
    .await;
    person.await.unwrap();
    let waited = began.elapsed();
    assert!(waited >= Duration::from_secs(80), "{waited:?}");
    let allowed = result(&steps[2]);
    assert!(
        allowed.contains("app_allowed") && allowed.contains("\"input_dispatched\":false"),
        "{allowed}"
    );
    assert!(
        result(&steps[4]).contains("\"input_dispatched\":true"),
        "{}",
        result(&steps[4])
    );
    assert_eq!(window.ask("read")["text"], format!("{TYPED} again!"));
    assert_eq!(
        screen.status().await.unwrap().off_reason.as_deref(),
        Some("task_finished")
    );

    // 6. Ctrl+Alt+Escape ends access at once.
    window.bring_to_front();
    assert!(screen.enable(grant).await.unwrap().enabled);
    assert_eq!(window.ask("stop")["stop_shortcut_sent"], true);
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(
        screen.status().await.unwrap().off_reason.as_deref(),
        Some("emergency_stop")
    );

    drop(window);
    h.shutdown().await.unwrap();
    model.abort();
}
