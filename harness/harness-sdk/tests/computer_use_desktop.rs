//! Manual acceptance on a real Windows desktop. Ignored by default: it covers the
//! primary display with a harmless test window for about a minute and sends real
//! mouse and keyboard input to it. No model is called: a stand-in on localhost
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

/// A stand-in model speaking the Responses format. It asks for: observe, click
/// the middle of the screen, observe, type, observe, then answers in text.
/// Every later request gets a text answer.
async fn stand_in_model() -> (String, Arc<Mutex<Vec<Seen>>>, tokio::task::JoinHandle<()>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::<Seen>::new()));
    let log = seen.clone();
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
            let output = match step {
                0 | 2 | 4 => call(json!({"action":"observe"})),
                1 => {
                    let (id, width, height) = observation(result.as_deref().unwrap_or(""));
                    call(json!({"action":"click","observation_id":id,"x":width/2,"y":height/2}))
                }
                3 => {
                    let (id, _, _) = observation(result.as_deref().unwrap_or(""));
                    call(json!({"action":"type","observation_id":id,"text":TYPED}))
                }
                5 => text("Typed the sentence."),
                _ => text("Hello."),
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
    (url, seen, server)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "covers the primary display and sends real input for about a minute; run by hand"]
async fn a_real_desktop_is_observed_clicked_typed_and_stopped() {
    let program = PathBuf::from(env!("CARGO_BIN_EXE_openworker-harness"));
    let fixture = program.parent().unwrap().join("examples/fixture.exe");
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let out = std::env::var_os("OPENWORKER_DESKTOP_TEST_OUT").map(PathBuf::from);

    // The engine exactly as the TypeScript SDK and the Agent Teams CLI start it.
    let (url, seen, model) = stand_in_model().await;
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
                .approvals(Approvals::Never)
                .default_model(Model::new("Fixture", "fixture")),
        )
        .await
        .unwrap();
    let session = agent.new_session().await.unwrap();
    let sid = session.id().to_owned();
    let control = |request: Value| {
        let (h, sid) = (&h, sid.clone());
        async move {
            h.client()
                .request(
                    "tool/control",
                    json!({"session_id":sid,"tool":"computer.use","request":request}),
                )
                .await
        }
    };
    let grant = json!({"action":"enable","share_with_model":true,"allow_input":true,"duration_seconds":120});

    let mut window = Window::open(fixture);
    window.bring_to_front();
    assert_eq!(window.ask("read")["text"], "");

    // 1. Observe, click, type: one turn, input allowed.
    let granted = control(grant.clone()).await.unwrap();
    assert_eq!(granted["control"], true, "{granted}");
    let run = session
        .send("Type the sentence into the window.")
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
    let steps = seen.lock().unwrap().clone();
    assert_eq!(steps.len(), 6, "model requests in the first turn");
    assert!(
        !steps[0].any_image,
        "no screenshot before the first observe"
    );
    for (index, name) in [(1, "before"), (3, "after-click"), (5, "after-typing")] {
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
    for index in [2, 4] {
        let result = steps[index].result.as_deref().unwrap_or("");
        assert!(
            result.contains("input_dispatched"),
            "request {index}: {result}"
        );
    }
    assert_eq!(window.ask("read")["text"], TYPED, "the window's own text");

    // 2. Access that was used ends with the turn, and the stored screenshot is
    //    not sent again once it has ended.
    assert_eq!(
        control(json!({"action":"status"})).await.unwrap(),
        json!({"enabled":false,"reason":"task_finished"})
    );
    let run = session
        .send("Say hello.")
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
    let later = seen.lock().unwrap()[6].clone();
    assert!(!later.any_image, "a screenshot was sent after access ended");

    // 3. Ctrl+Alt+Escape ends access at once.
    window.bring_to_front();
    assert_eq!(control(grant).await.unwrap()["enabled"], true);
    assert_eq!(window.ask("stop")["stop_shortcut_sent"], true);
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(
        control(json!({"action":"status"})).await.unwrap(),
        json!({"enabled":false,"reason":"emergency_stop"})
    );

    drop(window);
    h.shutdown().await.unwrap();
    model.abort();
}
