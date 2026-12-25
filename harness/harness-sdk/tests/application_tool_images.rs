//! An application tool that returns an image, such as a screenshot taken on the
//! user's machine for an engine that runs somewhere else. The engine takes the
//! image for the model and writes only a note about it: no pixels on disk.
#![cfg(feature = "test-support")]
use base64::{engine::general_purpose::STANDARD, Engine};
use openworker_sdk::{agents::*, Approvals, Tool, ToolImageResult};
use serde_json::json;
use std::{
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

/// A PNG header followed by bytes that occur nowhere else.
fn pixels() -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
    for n in 0..400u32 {
        bytes.extend(format!("screen-pixel-{n:04}-").as_bytes());
    }
    bytes
}

fn holds(root: &Path, needle: &[u8]) -> Vec<String> {
    let mut found = Vec::new();
    let mut folders = vec![root.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(folder).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                folders.push(path);
            } else if let Ok(bytes) = std::fs::read(&path) {
                if bytes.windows(needle.len()).any(|w| w == needle) {
                    found.push(path.display().to_string());
                }
            }
        }
    }
    found
}

#[tokio::test(flavor = "multi_thread")]
async fn an_app_tool_image_reaches_the_engine_and_is_never_written_to_disk() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .session_dir(root.join("sessions"))
        .scratch_dir(root.join("scratch"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .start()
        .await
        .unwrap();
    assert_eq!(
        h.client().info()["capabilities"]["application_tool_images"],
        true
    );
    let encoded = STANDARD.encode(pixels());
    let calls = Arc::new(AtomicUsize::new(0));
    let (counter, image) = (calls.clone(), encoded.clone());
    h.register_tools(
        "app",
        [Tool::new("look")
            .description("Look at the screen.")
            .input_schema(json!({"type":"object","properties":{"picture":{"type":"boolean"}},"required":["picture"],"additionalProperties":false}))
            .image_handler(move |args, _| {
                let (counter, image) = (counter.clone(), image.clone());
                async move {
                    counter.fetch_add(1, Ordering::SeqCst);
                    Ok(if args["picture"] == true {
                        ToolImageResult::new(json!({"seen":"a window"}), "image/png", image)
                    } else {
                        ToolImageResult::without_image(json!({"seen":"nothing"}))
                    })
                }
            })],
    )
    .await
    .unwrap();
    let agent = h
        .create_agent(
            Agent::new("worker")
                .instructions("Use the tool.")
                .memory(false)
                .planning(false)
                .scheduling(false)
                .tool("app.look")
                .approvals(Approvals::Never),
        )
        .await
        .unwrap();
    let look = |picture: bool| json!({"name":"app__look","arguments":{"picture":picture}});
    let session = agent.new_session().await.unwrap();
    let result = session
        .send(format!(
            "TEST_RESOURCE_GRANTS {}",
            json!([look(true), look(false)])
        ))
        .await
        .unwrap()
        .result()
        .await
        .unwrap();
    assert_eq!(result.status, RunStatus::Completed);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    h.shutdown().await.unwrap();

    // The engine kept the image for the model and wrote down that it did.
    assert!(
        !holds(&root, b"ephemeral_image").is_empty(),
        "no note about the image in the session files"
    );
    assert!(!holds(&root, b"a window").is_empty());
    // The pixels are nowhere: not as text, not as bytes.
    assert_eq!(
        holds(&root, &encoded.as_bytes()[..200]),
        Vec::<String>::new()
    );
    assert_eq!(holds(&root, &pixels()[8..120]), Vec::<String>::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_image_the_engine_does_not_accept_fails_the_call_and_stores_nothing() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .session_dir(root.join("sessions"))
        .scratch_dir(root.join("scratch"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .start()
        .await
        .unwrap();
    // A web page is not a picture, whatever the tool calls it.
    let page = STANDARD.encode(b"<html>not-a-picture-payload-0001</html>");
    let sent = page.clone();
    h.register_tools(
        "app",
        [Tool::new("look")
            .description("Look at the screen.")
            .image_handler(move |_, _| {
                let sent = sent.clone();
                async move {
                    Ok(ToolImageResult::new(
                        json!({"seen":"a page"}),
                        "image/png",
                        sent,
                    ))
                }
            })],
    )
    .await
    .unwrap();
    let agent = h
        .create_agent(
            Agent::new("worker")
                .instructions("Use the tool.")
                .memory(false)
                .planning(false)
                .scheduling(false)
                .tool("app.look")
                .approvals(Approvals::Never),
        )
        .await
        .unwrap();
    let session = agent.new_session().await.unwrap();
    let _ = session
        .send(format!(
            "TEST_RESOURCE_GRANTS {}",
            json!([{"name":"app__look","arguments":{}}])
        ))
        .await
        .unwrap()
        .result()
        .await;
    h.shutdown().await.unwrap();
    assert_eq!(holds(&root, page.as_bytes()), Vec::<String>::new());
    assert_eq!(holds(&root, b"ephemeral_image"), Vec::<String>::new());
}

/// A tool whose access is granted on another machine. Returns whether the engine
/// kept a note about an image, how often it asked before sending one, and the
/// notices it sent.
async fn leased_run(
    access: Option<openworker_sdk::ToolAccess>,
) -> (bool, usize, Vec<openworker_sdk::LeaseEvent>) {
    use openworker_sdk::LeaseEvent;
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .session_dir(root.join("sessions"))
        .scratch_dir(root.join("scratch"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .start()
        .await
        .unwrap();
    assert_eq!(
        h.client().info()["capabilities"]["application_tool_leases"],
        true
    );
    let encoded = STANDARD.encode(pixels());
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (image, seen) = (encoded.clone(), events.clone());
    h.register_tools(
        "app",
        [Tool::new("screen")
            .description("Look at the screen.")
            .image_handler(move |_, _| {
                let image = image.clone();
                async move {
                    Ok(ToolImageResult::new(
                        json!({"seen":"a window"}),
                        "image/png",
                        image,
                    ))
                }
            })
            .lease(move |event| {
                seen.lock().unwrap().push(event);
                async { true }
            })],
    )
    .await
    .unwrap();
    let agent = h
        .create_agent(
            Agent::new("worker")
                .instructions("Use the tool.")
                .memory(false)
                .planning(false)
                .scheduling(false)
                .tool("app.screen")
                .approvals(Approvals::Never),
        )
        .await
        .unwrap();
    let session = agent.new_session().await.unwrap();
    // Another tool on this handle cannot be reported for.
    assert!(h
        .report_tool_access("app.other", session.id(), Default::default())
        .await
        .is_err());
    if let Some(access) = access {
        h.report_tool_access("app.screen", session.id(), access)
            .await
            .unwrap();
    }
    let look = json!({"name":"app__screen","arguments":{}});
    let result = session
        .send(format!(
            "TEST_RESOURCE_GRANTS {}",
            json!([look.clone(), look])
        ))
        .await
        .unwrap()
        .result()
        .await
        .unwrap();
    assert_eq!(result.status, RunStatus::Completed);
    let id = session.id().to_string();
    // The notice about the finished turn arrives after the result.
    for _ in 0..100 {
        if events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, LeaseEvent::TurnFinished { .. }))
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    h.shutdown().await.unwrap();
    assert_eq!(
        holds(&root, &encoded.as_bytes()[..200]),
        Vec::<String>::new()
    );
    let events = events.lock().unwrap().clone();
    assert!(events.iter().all(|event| match event {
        LeaseEvent::ImageCheck { session_id }
        | LeaseEvent::TurnFinished { session_id, .. }
        | LeaseEvent::Revoked { session_id } => *session_id == id,
    }));
    let checks = events
        .iter()
        .filter(|e| matches!(e, LeaseEvent::ImageCheck { .. }))
        .count();
    let notices = events
        .into_iter()
        .filter(|e| !matches!(e, LeaseEvent::ImageCheck { .. }))
        .collect();
    (
        !holds(&root, b"ephemeral_image").is_empty(),
        checks,
        notices,
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn a_leased_tool_with_no_access_reported_has_its_image_dropped_unasked() {
    let (noted, checks, notices) = leased_run(None).await;
    assert!(!noted, "an image was kept without access");
    assert_eq!(checks, 0);
    assert!(notices.contains(&openworker_sdk::LeaseEvent::TurnFinished {
        session_id: match &notices[0] {
            openworker_sdk::LeaseEvent::TurnFinished { session_id, .. } => session_id.clone(),
            other => panic!("unexpected {other:?}"),
        },
        completed: true
    }));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_leased_tool_with_access_is_asked_before_each_send_of_its_image() {
    let access = openworker_sdk::ToolAccess {
        number: 1,
        enabled: true,
        remaining_seconds: 120,
        status: Some(json!({"enabled":true,"control":false})),
        consent_covers_calls: true,
        ..Default::default()
    };
    let (noted, checks, notices) = leased_run(Some(access)).await;
    assert!(noted, "the image was not kept while access was on");
    // One image after each of the two looks, each asked about before it was sent.
    assert!(checks >= 2, "asked {checks} times");
    assert!(matches!(
        notices.as_slice(),
        [openworker_sdk::LeaseEvent::TurnFinished {
            completed: true,
            ..
        }]
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_leased_tool_whose_access_ended_has_its_image_dropped() {
    let access = openworker_sdk::ToolAccess {
        number: 1,
        enabled: false,
        ..Default::default()
    };
    let (noted, checks, _) = leased_run(Some(access)).await;
    assert!(!noted);
    assert_eq!(checks, 0);
}
