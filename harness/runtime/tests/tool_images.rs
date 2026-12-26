//! A tool's image must reach every provider API in the shape that API accepts.
//! Real HTTP at a loopback endpoint; no model keys or network.
use openworker_runtime::{
    connections::{Choice, Manager},
    model::Model,
    provider::{Error, Failure, TOOL_IMAGE_REJECTED},
};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const PNG: &str = "iVBORw0KGgo=";

fn history(with_image: bool) -> Vec<Value> {
    let output = if with_image {
        json!([
            {"type":"input_text","text":"captured"},
            {"type":"input_image","image_url":format!("data:image/png;base64,{PNG}"),"detail":"high"}
        ])
    } else {
        json!("captured")
    };
    vec![
        json!({"role":"user","content":"Look at the screen"}),
        json!({"type":"function_call","call_id":"call_1","name":"computer__use","arguments":"{\"action\":\"observe\"}"}),
        json!({"type":"function_call_output","call_id":"call_1","output":output}),
    ]
}

/// Send one request and return the body the provider received with the error
/// the caller saw. The fake provider always rejects with `status` and `error`.
async fn rejected(api: &str, with_image: bool, status: u16, error: Value) -> (Value, Error) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut bytes = Vec::new();
        let mut buf = [0u8; 4096];
        let body: Value = loop {
            let n = socket.read(&mut buf).await.unwrap();
            assert!(n > 0);
            bytes.extend_from_slice(&buf[..n]);
            if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
                let len: usize = headers
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length: "))
                    .unwrap()
                    .parse()
                    .unwrap();
                if bytes.len() >= end + 4 + len {
                    break serde_json::from_slice(&bytes[end + 4..end + 4 + len]).unwrap();
                }
            }
            assert!(bytes.len() < 1 << 20);
        };
        let reply = error.to_string();
        socket
            .write_all(
                format!(
                    "HTTP/1.1 {status} Rejected\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        body
    });
    let root = tempfile::tempdir().unwrap();
    let manager = Arc::new(Manager::open(root.path()).unwrap());
    let mut provider =
        json!({"name":"Fixture","api":api,"base_url":format!("http://{address}/v1")});
    if api != "chat-completions" {
        provider["credentials"] = json!({"api_key":"fixture-key","storage":"memory"});
    }
    manager.set_provider(provider).unwrap();
    let selected = manager
        .resolve(&Choice::new("Fixture", "fixture-model"))
        .unwrap();
    let mut model = Model::new(selected.model.clone(), false);
    model.connection = Some((manager, selected));
    let (tx, _rx) = tokio::sync::mpsc::channel(32);
    let failure = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        model.next("Be helpful.", &history(with_image), &[], tx),
    )
    .await
    .unwrap()
    .unwrap_err();
    let failure = failure
        .downcast_ref::<Error>()
        .unwrap_or_else(|| panic!("Not a provider error: {failure:#}"))
        .clone();
    (server.await.unwrap(), failure)
}

fn bad_request() -> Value {
    json!({"error":{"type":"invalid_request_error","message":"UPSTREAM_TEXT image input is not supported"}})
}

fn assert_marked(error: &Error) {
    assert_eq!(error.kind, Failure::Configuration);
    assert_eq!(error.http_status, Some(400));
    assert_eq!(error.code, Some(TOOL_IMAGE_REJECTED));
    assert!(!error.retryable());
    // Nothing the provider wrote reaches the caller.
    let shown = format!(
        "{error} {}",
        serde_json::to_string(&error.diagnostic()).unwrap()
    );
    assert!(shown.contains(TOOL_IMAGE_REJECTED));
    assert!(!shown.contains("UPSTREAM_TEXT"));
    assert!(!shown.contains(PNG));
}

#[tokio::test]
async fn chat_completions_sends_the_image_in_a_user_message_after_the_tool_result() {
    let (body, error) = rejected("chat-completions", true, 400, bad_request()).await;
    let messages = body["messages"].as_array().unwrap();
    let roles: Vec<_> = messages
        .iter()
        .map(|m| m["role"].as_str().unwrap())
        .collect();
    assert_eq!(roles, ["system", "user", "assistant", "tool", "user"]);
    assert_eq!(
        messages[3],
        json!({"role":"tool","tool_call_id":"call_1","content":"captured"})
    );
    assert_eq!(
        messages[4]["content"],
        json!([
            {"type":"text","text":"Image returned by the computer__use tool call call_1."},
            {"type":"image_url","image_url":{"url":format!("data:image/png;base64,{PNG}")}}
        ])
    );
    assert_marked(&error);
}

#[tokio::test]
async fn anthropic_sends_the_image_inside_the_tool_result() {
    let (body, error) = rejected("anthropic", true, 400, bad_request()).await;
    let last = body["messages"].as_array().unwrap().last().unwrap();
    assert_eq!(last["role"], "user");
    let result = &last["content"][0];
    assert_eq!(result["type"], "tool_result");
    assert_eq!(result["tool_use_id"], "call_1");
    assert_eq!(
        result["content"][0],
        json!({"type":"text","text":"captured"})
    );
    assert_eq!(
        result["content"][1],
        json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":PNG}})
    );
    assert_marked(&error);
}

#[tokio::test]
async fn gemini_sends_the_image_inside_the_function_response() {
    let error = json!({"error":{"code":400,"status":"INVALID_ARGUMENT","message":"UPSTREAM_TEXT"}});
    let (body, error) = rejected("gemini", true, 400, error).await;
    let contents = body["contents"].as_array().unwrap();
    let roles: Vec<_> = contents
        .iter()
        .map(|m| m["role"].as_str().unwrap())
        .collect();
    // No extra user turn: the image belongs to the function response itself.
    assert_eq!(roles, ["user", "model", "user"]);
    let response = &contents[2]["parts"][0]["functionResponse"];
    assert_eq!(response["name"], "computer__use");
    assert_eq!(response["response"], json!({"output":"captured"}));
    assert_eq!(
        response["parts"],
        json!([{"inlineData":{"mimeType":"image/png","data":PNG}}])
    );
    assert_eq!(contents[2]["parts"].as_array().unwrap().len(), 1);
    assert_marked(&error);
}

#[tokio::test]
async fn responses_sends_the_tool_output_parts_unchanged() {
    let (body, error) = rejected("responses", true, 400, bad_request()).await;
    let input = body["input"].as_array().unwrap();
    assert_eq!(input.len(), 3);
    assert_eq!(input[2], history(true)[2]);
    assert_marked(&error);
}

#[tokio::test]
async fn a_rejection_without_a_tool_image_is_reported_as_before() {
    for api in ["chat-completions", "anthropic", "gemini", "responses"] {
        let (body, error) = rejected(api, false, 400, bad_request()).await;
        assert!(!body.to_string().contains(PNG), "{api}");
        assert_eq!(error.kind, Failure::Configuration, "{api}");
        assert_ne!(error.code, Some(TOOL_IMAGE_REJECTED), "{api}");
    }
}

#[tokio::test]
async fn quota_and_authentication_failures_keep_their_own_cause() {
    let quota = json!({"error":{"code":"insufficient_quota","message":"UPSTREAM_TEXT"}});
    let (_, error) = rejected("chat-completions", true, 429, quota).await;
    assert_ne!(error.code, Some(TOOL_IMAGE_REJECTED));
    let (_, error) = rejected("chat-completions", true, 401, json!({"error":{}})).await;
    assert_eq!(error.kind, Failure::Authentication);
    assert_ne!(error.code, Some(TOOL_IMAGE_REJECTED));
}

/// Prompt content copied for trace exports never carries a tool's image.
#[test]
fn exported_prompt_content_withholds_a_tool_image() {
    let exported = openworker_runtime::model::public_items(&history(true));
    let text = serde_json::to_string(&exported).unwrap();
    assert!(!text.contains(PNG));
    assert!(!text.contains("base64"));
    assert!(text.contains("content_withheld"));
    // The words of the tool result stay, and so does everything else.
    assert_eq!(exported.len(), history(true).len());
    let without = history(false);
    assert_eq!(openworker_runtime::model::public_items(&without), without);
}
