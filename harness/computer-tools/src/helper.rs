//! The computer-use tool as a helper program, for apps whose engine runs on a
//! server. The helper runs on the machine whose screen is used. It holds the
//! screen access and every guard, exactly as the tool does inside a local
//! engine; the app only passes requests through.
//!
//! One JSON object per line in, one per line out. Screen access is asked for
//! with `control`, by the app, after the person agreed: a `call` (what the model
//! asked for) can never grant it. When the input ends, the app that started the
//! helper is gone, and the helper stops with it.
//!
//! Requests: `{"id":"1","method":"hello"}`, `control` (`session`, `request`),
//! `call` (`session`, `turn`, `call`, `arguments`), `cancel` (`target`),
//! `turn_finished` (`session`, `completed`), `revoke` (`session`) and `state`
//! (`session`). Replies carry the same `id` with `result`, `error` or, while a
//! call runs, `progress`.
use crate::Computer;
use openworker_tools::{CancellationToken, Tool, ToolContext, ToolError, ToolProgress};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, Read, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

/// Changes when a request or a reply changes shape.
pub const PROTOCOL: u32 = 1;
/// A control request is at most 4000 bytes and an action is small. A screenshot
/// only ever travels out.
const MAX_LINE: usize = 16_384;
/// The tool acts on one screen: more than a few calls at once is a mistake.
const MAX_CALLS: usize = 4;

type Out = Arc<Mutex<Box<dyn Write + Send>>>;
type Calls = Arc<Mutex<HashMap<String, CancellationToken>>>;

fn send(out: &Out, value: Value) {
    // A `Value` prints on one line: line breaks inside text are escaped.
    let mut out = out.lock().unwrap();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}
fn reply(out: &Out, id: &Value, result: Result<Value, ToolError>) {
    send(
        out,
        match result {
            Ok(result) => json!({"id":id,"result":result}),
            Err(e) => json!({"id":id,"error":{"code":e.code,"message":e.message}}),
        },
    );
}
fn invalid(message: &str) -> ToolError {
    ToolError::new("invalid_request", message)
}
fn name<'a>(request: &'a Value, field: &str, longest: usize) -> Result<&'a str, ToolError> {
    request[field]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= longest && !s.chars().any(char::is_control))
        .ok_or_else(|| invalid(&format!("Missing or invalid \"{field}\"")))
}

enum Line {
    End,
    TooLong,
    Text(Vec<u8>),
}
fn read_line(input: &mut impl BufRead) -> std::io::Result<Line> {
    let mut line = Vec::new();
    let read = input
        .by_ref()
        .take(MAX_LINE as u64 + 1)
        .read_until(b'\n', &mut line)?;
    if read == 0 {
        return Ok(Line::End);
    }
    if line.last() == Some(&b'\n') || line.len() <= MAX_LINE {
        return Ok(Line::Text(line));
    }
    // Too long: skip what is left of it, keeping nothing.
    loop {
        let mut rest = Vec::new();
        let read = input
            .by_ref()
            .take(MAX_LINE as u64)
            .read_until(b'\n', &mut rest)?;
        if read == 0 || rest.last() == Some(&b'\n') {
            return Ok(Line::TooLong);
        }
    }
}

/// Answers requests from `input` on `output` until `input` ends.
pub fn serve(mut input: impl BufRead, output: impl Write + Send + 'static) -> std::io::Result<()> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_time()
        .build()?;
    let tool = Arc::new(Computer::default());
    let out: Out = Arc::new(Mutex::new(Box::new(output)));
    let calls: Calls = Default::default();
    loop {
        let line = match read_line(&mut input)? {
            Line::End => break,
            Line::TooLong => {
                reply(
                    &out,
                    &Value::Null,
                    Err(ToolError::new("request_too_large", "Request line too long")),
                );
                continue;
            }
            Line::Text(line) => line,
        };
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let Ok(request) = serde_json::from_slice::<Value>(&line) else {
            reply(
                &out,
                &Value::Null,
                Err(invalid("Expected one JSON object per line")),
            );
            continue;
        };
        let Ok(id) = name(&request, "id", 100) else {
            reply(
                &out,
                &Value::Null,
                Err(invalid("Missing or invalid \"id\"")),
            );
            continue;
        };
        let id = json!(id);
        if request["method"] == "call" {
            match start_call(&runtime, &tool, &out, &calls, &id, &request) {
                Ok(()) => {}
                Err(e) => reply(&out, &id, Err(e)),
            }
        } else {
            reply(&out, &id, answer(&tool, &calls, &request));
        }
    }
    // The app is gone. Stop what is running, and let each call say how it ended.
    for token in calls.lock().unwrap().values() {
        token.cancel();
    }
    let waited = Instant::now();
    while !calls.lock().unwrap().is_empty() && waited.elapsed() < Duration::from_secs(5) {
        std::thread::sleep(Duration::from_millis(10));
    }
    runtime.shutdown_timeout(Duration::from_secs(1));
    Ok(())
}

fn answer(tool: &Computer, calls: &Calls, request: &Value) -> Result<Value, ToolError> {
    match request["method"].as_str() {
        Some("hello") => Ok(json!({
            "protocol":PROTOCOL,
            "tool":tool.descriptor(),
            "platform":if cfg!(windows) { Some("windows") } else { None },
        })),
        Some("control") => {
            let session = name(request, "session", 200)?;
            let control = request["request"].clone();
            let response = tool.control(session, control.clone())?;
            // `record` is what the app's server may keep for audit: what was
            // granted, never screen content. `keeps_images`: the grant is as it
            // was (a pause, an answer about one program), so a screenshot the
            // model has not seen yet may still be shown to it. Otherwise the
            // engine must drop the one it holds.
            Ok(json!({
                "record":tool.control_record(&control, &response),
                "keeps_images":control["action"] == "status" || tool.control_keeps_images(&control),
                "response":response,
            }))
        }
        Some("turn_finished") => {
            let session = name(request, "session", 200)?;
            let completed = request["completed"]
                .as_bool()
                .ok_or_else(|| invalid("Missing \"completed\""))?;
            tool.turn_finished(session, completed);
            Ok(json!({}))
        }
        Some("revoke") => {
            tool.revoke(name(request, "session", 200)?);
            Ok(json!({}))
        }
        Some("state") => {
            let session = name(request, "session", 200)?;
            // Endings first: asking for them also ends access whose time ran out.
            let ended: Vec<Value> = tool
                .ended_records()
                .into_iter()
                .map(|(session, change)| json!({"session":session,"change":change}))
                .collect();
            Ok(json!({
                "status":tool.model_context(session),
                "images_allowed":tool.images_allowed(session),
                "consent_covers_calls":tool.consent_covers_calls(session),
                "ended":ended,
            }))
        }
        Some("cancel") => {
            if let Some(token) = calls.lock().unwrap().get(name(request, "target", 100)?) {
                token.cancel();
            }
            Ok(json!({}))
        }
        _ => Err(ToolError::new("unknown_method", "Unknown method")),
    }
}

fn start_call(
    runtime: &tokio::runtime::Runtime,
    tool: &Arc<Computer>,
    out: &Out,
    calls: &Calls,
    id: &Value,
    request: &Value,
) -> Result<(), ToolError> {
    let session = name(request, "session", 200)?.to_owned();
    let turn = request["turn"].as_str().unwrap_or_default().to_owned();
    let call = request["call"].as_str().unwrap_or_default().to_owned();
    let arguments = request["arguments"].clone();
    let key = id.as_str().unwrap_or_default().to_owned();
    let token = CancellationToken::new();
    {
        let mut running = calls.lock().unwrap();
        if running.contains_key(&key) {
            return Err(invalid("A call with this id is still running"));
        }
        if running.len() >= MAX_CALLS {
            return Err(ToolError::new("capacity", "Too many calls at once"));
        }
        running.insert(key.clone(), token.clone());
    }
    let (progress, mut steps) = tokio::sync::mpsc::channel::<ToolProgress>(8);
    let context = ToolContext::new(session, turn, call, PathBuf::new(), token, progress);
    let (tool, out, calls, id) = (tool.clone(), out.clone(), calls.clone(), id.clone());
    runtime.spawn(async move {
        let result = {
            let work = tool.call(context, arguments);
            tokio::pin!(work);
            loop {
                tokio::select! {
                    result = &mut work => break result,
                    Some(step) = steps.recv() => send(
                        &out,
                        json!({"id":id,"progress":{"message":step.message,"data":step.data}}),
                    ),
                }
            }
        };
        // Same envelope as an app tool's result: `output`, and `images` apart
        // from it, so the pixels are never mistaken for data to keep.
        reply(
            &out,
            &id,
            result.map(|done| json!({"output":done.data,"images":done.images})),
        );
        calls.lock().unwrap().remove(&key);
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    struct Input(mpsc::Receiver<Vec<u8>>, Vec<u8>);
    impl Read for Input {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            if self.1.is_empty() {
                match self.0.recv() {
                    Ok(bytes) => self.1 = bytes,
                    Err(_) => return Ok(0),
                }
            }
            let n = buffer.len().min(self.1.len());
            buffer[..n].copy_from_slice(&self.1[..n]);
            self.1.drain(..n);
            Ok(n)
        }
    }
    struct Output(mpsc::Sender<Vec<u8>>);
    impl Write for Output {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            let _ = self.0.send(bytes.to_vec());
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    /// A helper running in this process, as an app would talk to it.
    struct Helper {
        to: Option<mpsc::Sender<Vec<u8>>>,
        from: mpsc::Receiver<Vec<u8>>,
        pending: Vec<u8>,
        served: Option<std::thread::JoinHandle<std::io::Result<()>>>,
    }
    impl Helper {
        fn start() -> Self {
            let (to, input) = mpsc::channel();
            let (output, from) = mpsc::channel();
            let served = std::thread::spawn(move || {
                serve(
                    std::io::BufReader::new(Input(input, Vec::new())),
                    Output(output),
                )
            });
            Self {
                to: Some(to),
                from,
                pending: Vec::new(),
                served: Some(served),
            }
        }
        fn write(&self, line: &str) {
            let to = self.to.as_ref().unwrap();
            to.send(format!("{line}\n").into_bytes()).unwrap();
        }
        fn read(&mut self) -> Value {
            loop {
                if let Some(end) = self.pending.iter().position(|b| *b == b'\n') {
                    let line: Vec<u8> = self.pending.drain(..=end).collect();
                    return serde_json::from_slice(&line).unwrap();
                }
                let more = self
                    .from
                    .recv_timeout(Duration::from_secs(20))
                    .expect("the helper did not answer");
                self.pending.extend(more);
            }
        }
        fn ask(&mut self, request: Value) -> Value {
            self.write(&request.to_string());
            let answer = self.read();
            assert_eq!(answer["id"], request["id"]);
            answer
        }
        /// Ends the input, as when the app goes away. The helper must return.
        fn close(mut self) {
            self.to.take();
            self.served.take().unwrap().join().unwrap().unwrap();
        }
    }

    #[test]
    fn hello_names_the_tool_the_protocol_and_the_system() {
        let mut helper = Helper::start();
        let hello = helper.ask(json!({"id":"1","method":"hello"}));
        assert_eq!(hello["result"]["protocol"], PROTOCOL);
        assert_eq!(hello["result"]["tool"]["qualified_name"], "computer.use");
        assert_eq!(hello["result"]["tool"]["input_schema"]["type"], "object");
        assert_eq!(
            hello["result"]["platform"],
            if cfg!(windows) {
                json!("windows")
            } else {
                Value::Null
            }
        );
        helper.close();
    }

    #[test]
    fn nothing_works_before_the_app_asks_for_access() {
        let mut helper = Helper::start();
        let status = helper
            .ask(json!({"id":"1","method":"control","session":"a","request":{"action":"status"}}));
        assert_eq!(
            status["result"]["response"],
            json!({"enabled":false,"reason":"not_enabled"})
        );
        assert_eq!(status["result"]["record"], Value::Null);
        // What the model asks for is a call. A call cannot grant access, and one
        // shaped like a control request is refused as an unknown action.
        let look = helper.ask(
            json!({"id":"2","method":"call","session":"a","turn":"t","call":"c","arguments":{"action":"observe"}}),
        );
        assert_eq!(look["error"]["code"], "computer_access_disabled");
        assert!(look.get("result").is_none());
        let grant = helper.ask(
            json!({"id":"3","method":"call","session":"a","arguments":{"action":"enable","share_with_model":true,"allow_input":true}}),
        );
        assert_eq!(grant["error"]["code"], "invalid_arguments");
        let state = helper.ask(json!({"id":"4","method":"state","session":"a"}));
        assert_eq!(state["result"]["images_allowed"], false);
        assert_eq!(state["result"]["consent_covers_calls"], false);
        assert_eq!(state["result"]["status"]["enabled"], false);
        assert_eq!(state["result"]["ended"], json!([]));
        helper.close();
    }

    #[test]
    fn a_bad_request_is_refused_and_the_helper_keeps_answering() {
        let mut helper = Helper::start();
        helper.write("this is not JSON");
        let answer = helper.read();
        assert_eq!(answer["id"], Value::Null);
        assert_eq!(answer["error"]["code"], "invalid_request");
        helper.write(&json!({"method":"hello"}).to_string());
        assert_eq!(helper.read()["error"]["code"], "invalid_request");
        helper.write(&json!({"id":7,"method":"hello"}).to_string());
        assert_eq!(helper.read()["error"]["code"], "invalid_request");
        let unknown = helper.ask(json!({"id":"1","method":"enable"}));
        assert_eq!(unknown["error"]["code"], "unknown_method");
        let nameless = helper.ask(json!({"id":"2","method":"state"}));
        assert_eq!(nameless["error"]["code"], "invalid_request");
        let unfinished = helper.ask(json!({"id":"3","method":"turn_finished","session":"a"}));
        assert_eq!(unfinished["error"]["code"], "invalid_request");
        // A line longer than any real request is dropped whole, not read in part.
        helper
            .write(&json!({"id":"4","method":"hello","padding":"x".repeat(MAX_LINE)}).to_string());
        let long = helper.read();
        assert_eq!(long["id"], Value::Null);
        assert_eq!(long["error"]["code"], "request_too_large");
        helper.write("");
        let cancel = helper.ask(json!({"id":"5","method":"cancel","target":"nothing"}));
        assert_eq!(cancel["result"], json!({}));
        let hello = helper.ask(json!({"id":"6","method":"hello"}));
        assert_eq!(hello["result"]["protocol"], PROTOCOL);
        helper.close();
    }

    #[test]
    fn access_needs_the_same_explicit_request_as_inside_an_engine() {
        let mut helper = Helper::start();
        let mut ask = |request: Value| {
            helper.ask(json!({"id":"1","method":"control","session":"a","request":request}))
        };
        for request in [
            json!({"action":"enable"}),
            json!({"action":"enable","share_with_model":false,"allow_input":false}),
            json!({"action":"enable","share_with_model":true}),
            json!({"action":"enable","share_with_model":true,"allow_input":false,"duration_seconds":59}),
            json!({"action":"enable","share_with_model":true,"allow_input":false,"scope":"forever"}),
            json!({"action":"enable","share_with_model":true,"allow_input":false,"extra":1}),
            json!({"action":"status","extra":1}),
            json!("enable"),
        ] {
            assert_eq!(
                ask(request.clone())["error"]["code"],
                "invalid_control",
                "{request}"
            );
        }
        if !cfg!(windows) {
            let refused =
                ask(json!({"action":"enable","share_with_model":true,"allow_input":false}));
            assert_eq!(refused["error"]["code"], "unsupported_platform");
        }
        helper.close();
    }

    /// A pause belongs to one screen: the helper on another person's machine is
    /// another process with its own list.
    #[test]
    fn a_pause_is_kept_per_helper_and_ends_only_when_everyone_released_it() {
        let mut mine = Helper::start();
        let mut theirs = Helper::start();
        let control = |helper: &mut Helper, session: &str, action: &str| {
            helper.ask(
                json!({"id":"1","method":"control","session":session,"request":{"action":action}}),
            )["result"]
                .clone()
        };
        let held = control(&mut mine, "a", "hold");
        assert_eq!(held["response"], json!({"paused":true}));
        assert_eq!(held["keeps_images"], true);
        control(&mut mine, "b", "hold");
        assert_eq!(
            control(&mut mine, "a", "release")["response"],
            json!({"paused":true})
        );
        assert_eq!(
            control(&mut theirs, "a", "release")["response"],
            json!({"paused":false})
        );
        let free = control(&mut mine, "b", "release");
        assert_eq!(free["response"], json!({"paused":false}));
        assert_eq!(free["keeps_images"], true);
        assert_eq!(control(&mut mine, "a", "status")["keeps_images"], true);
        // Ending access is a change to the grant: the engine must drop the image.
        assert_eq!(control(&mut mine, "a", "disable")["keeps_images"], false);
        mine.close();
        theirs.close();
    }

    /// Needs a desktop session. On a locked screen the watcher ends access at
    /// once, which is right, and leaves nothing to check here.
    #[cfg(windows)]
    #[test]
    fn a_second_conversation_may_have_access_and_cannot_end_the_first_ones() {
        let mut helper = Helper::start();
        let enable = json!({"action":"enable","share_with_model":true,"allow_input":false,"duration_seconds":120,"scope":"session"});
        let granted =
            helper.ask(json!({"id":"1","method":"control","session":"a","request":enable}));
        assert_eq!(granted["result"]["response"]["enabled"], true);
        assert_eq!(granted["result"]["response"]["control"], false);
        assert_eq!(
            granted["result"]["record"],
            json!({"action":"enable","input":false,"duration_seconds":120,"scope":"session","enabled":true})
        );
        // The tool lets several conversations hold access and take turns on the
        // screen. An app that wants one at a time, as the desktop app does,
        // refuses the second one itself.
        let other = helper.ask(json!({"id":"2","method":"control","session":"b","request":enable}));
        assert_eq!(other["result"]["response"]["enabled"], true);
        helper
            .ask(json!({"id":"3","method":"control","session":"b","request":{"action":"disable"}}));
        helper.ask(json!({"id":"4","method":"revoke","session":"b"}));
        helper.ask(json!({"id":"5","method":"turn_finished","session":"b","completed":false}));
        // Access for the session outlives a turn, even a failed one.
        helper.ask(json!({"id":"6","method":"turn_finished","session":"a","completed":false}));
        let state = helper.ask(json!({"id":"7","method":"state","session":"a"}));
        if state["result"]["status"]["reason"] == "screen_locked" {
            eprintln!("skipped: the screen is locked");
            return helper.close();
        }
        assert_eq!(state["result"]["status"]["enabled"], true);
        assert_eq!(state["result"]["images_allowed"], true);
        assert_eq!(state["result"]["consent_covers_calls"], true);
        assert_eq!(state["result"]["ended"], json!([]));
        let elsewhere = helper.ask(json!({"id":"8","method":"state","session":"b"}));
        assert_eq!(elsewhere["result"]["images_allowed"], false);
        assert_eq!(elsewhere["result"]["status"]["enabled"], false);
        // The stop notice ends it, and the ending is reported once.
        helper.ask(json!({"id":"9","method":"revoke","session":"a"}));
        let stopped = helper.ask(json!({"id":"10","method":"state","session":"a"}));
        assert_eq!(
            stopped["result"]["status"],
            json!({"enabled":false,"reason":"stopped"})
        );
        assert_eq!(stopped["result"]["images_allowed"], false);
        assert_eq!(
            stopped["result"]["ended"],
            json!([{"session":"a","change":{"action":"ended","reason":"stopped"}}])
        );
        let again = helper.ask(json!({"id":"11","method":"state","session":"a"}));
        assert_eq!(again["result"]["ended"], json!([]));
        let look = helper
            .ask(json!({"id":"12","method":"call","session":"a","arguments":{"action":"observe"}}));
        assert_eq!(look["error"]["code"], "computer_access_disabled");
        helper.close();
    }

    /// Access for one turn ends with a turn that failed.
    #[cfg(windows)]
    #[test]
    fn access_for_one_turn_ends_when_the_turn_fails() {
        let mut helper = Helper::start();
        helper.ask(json!({"id":"1","method":"control","session":"a","request":
            {"action":"enable","share_with_model":true,"allow_input":true}}));
        helper.ask(json!({"id":"2","method":"turn_finished","session":"a","completed":false}));
        let state = helper.ask(json!({"id":"3","method":"state","session":"a"}));
        if state["result"]["status"]["reason"] == "screen_locked" {
            eprintln!("skipped: the screen is locked");
            return helper.close();
        }
        assert_eq!(
            state["result"]["status"],
            json!({"enabled":false,"reason":"task_failed"})
        );
        assert_eq!(
            state["result"]["ended"],
            json!([{"session":"a","change":{"action":"ended","reason":"task_failed"}}])
        );
        helper.close();
    }
}
