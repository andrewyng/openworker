//! The helper as a separate program, the way an app starts it.
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const HELPER: &str = env!("CARGO_BIN_EXE_openworker-computer-helper");

#[test]
fn it_says_its_version_and_refuses_unknown_arguments() {
    let version = Command::new(HELPER).arg("--version").output().unwrap();
    assert!(version.status.success());
    let text = String::from_utf8(version.stdout).unwrap();
    assert!(text.starts_with("openworker-computer-helper ") && text.trim().ends_with("protocol 1"));
    let unknown = Command::new(HELPER).arg("--enable").output().unwrap();
    assert_eq!(unknown.status.code(), Some(2));
    assert!(unknown.stdout.is_empty());
}

#[test]
fn it_answers_over_its_pipes_and_stops_when_the_app_goes_away() {
    let mut helper = Command::new(HELPER)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut input = helper.stdin.take().unwrap();
    let mut output = BufReader::new(helper.stdout.take().unwrap());
    let mut ask = |request: Value| -> Value {
        writeln!(input, "{request}").unwrap();
        input.flush().unwrap();
        let mut line = String::new();
        output.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    };
    let hello = ask(json!({"id":"1","method":"hello"}));
    assert_eq!(hello["result"]["tool"]["qualified_name"], "computer.use");
    let look =
        ask(json!({"id":"2","method":"call","session":"a","arguments":{"action":"observe"}}));
    assert_eq!(look["error"]["code"], "computer_access_disabled");
    // Nothing but answers is ever printed: an app reads every line as one.
    let state = ask(json!({"id":"3","method":"state","session":"a"}));
    assert_eq!(state["result"]["images_allowed"], false);
    drop(ask);
    drop(input);
    let started = Instant::now();
    loop {
        if let Some(status) = helper.try_wait().unwrap() {
            assert!(status.success());
            break;
        }
        if started.elapsed() > Duration::from_secs(10) {
            let _ = helper.kill();
            panic!("the helper outlived the app that started it");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}
