use super::*;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

async fn fixture(board: bool) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        for step in 0..(if board { 2 } else { 1 }) {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            let mut size = None;
            loop {
                let mut line = String::new();
                assert_ne!(socket.read_line(&mut line).await.unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
                if let Some(value) = line.to_lowercase().strip_prefix("content-length:") {
                    size = Some(value.trim().parse::<usize>().unwrap());
                }
            }
            let mut body = vec![0; size.unwrap()];
            socket.read_exact(&mut body).await.unwrap();
            let body: Value = serde_json::from_slice(&body).unwrap();
            assert!(body["messages"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v.to_string().contains("Hello fixture")));
            let calls_board = board && step == 0;
            let delta = if calls_board {
                let catalog = body["tools"].as_array().unwrap();
                let name = catalog
                    .iter()
                    .filter_map(|v| v["function"]["name"].as_str())
                    .find(|v| v.ends_with("list"))
                    .expect("registered Board tool");
                json!({"content":"Checking the Board.","tool_calls":[{"index":0,"id":"list-fixture","type":"function","function":{"name":name,"arguments":"{}"}}]})
            } else {
                if board {
                    assert!(
                        body["messages"].to_string().contains("board-receipt-42"),
                        "missing Board response"
                    );
                }
                json!({"content":"Hello from ACP"})
            };
            let chunk = json!({"id":"fixture","choices":[{"index":0,"delta":delta,"finish_reason":if calls_board {"tool_calls"} else {"stop"}}]});
            let response = format!("data: {chunk}\n\ndata: [DONE]\n\n");
            socket.get_mut().write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",response.len(),response).as_bytes()).await.unwrap();
        }
    });
    format!("http://{addr}/v1")
}

async fn exchange(launch: Launch, saved: Option<String>) -> String {
    let cwd = launch.workspace.clone();
    let board = launch.board;
    let servers = if board {
        json!([{"type":"acp","name":"openworker","serverId":"assigned-board"}])
    } else {
        json!([])
    };
    let (client, server) = tokio::io::duplex(65536);
    let (read, write) = tokio::io::split(server);
    let transport = agent_client_protocol::ByteStreams::new(write.compat_write(), read.compat());
    let serve = serve_transport(launch, Default::default(), Default::default(), transport);
    let drive = async {
        let (read, mut write) = tokio::io::split(client);
        let mut reader = BufReader::new(read).lines();
        let mut request = async |id: u32, method: &str, params: Value| {
            let msg = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
            write
                .write_all(format!("{msg}\n").as_bytes())
                .await
                .unwrap();
            let mut updates = vec![];
            loop {
                let line = reader
                    .next_line()
                    .await
                    .unwrap()
                    .expect("unexpected ACP EOF");
                let response: Value = serde_json::from_str(&line).unwrap();
                if response["method"] == "session/request_permission" {
                    assert!(board);
                    assert_eq!(response["params"]["sessionId"], msg["params"]["sessionId"]);
                    let answer = json!({"jsonrpc":"2.0","id":response["id"],"result":{"outcome":{"outcome":"selected","optionId":"allow"}}});
                    write
                        .write_all(format!("{answer}\n").as_bytes())
                        .await
                        .unwrap();
                    continue;
                }
                if response["method"] == "mcp/message" {
                    assert!(board);
                    let p = &response["params"];
                    assert_eq!(p["serverId"], "assigned-board");
                    let result = match p["method"].as_str() {
                        Some("tools/list") => {
                            json!({"tools":[{"name":"work_list","description":"List tickets","inputSchema":{"type":"object","properties":{}}}]})
                        }
                        Some("tools/call") => {
                            assert_eq!(p["sessionId"], msg["params"]["sessionId"]);
                            assert_eq!(p["params"]["name"], "work_list");
                            assert!(p["toolCallId"].is_string());
                            json!({"content":[{"type":"text","text":"\"board-receipt-42\""}]})
                        }
                        _ => panic!("unexpected method"),
                    };
                    let answer =
                        json!({"jsonrpc":"2.0","id":response["id"],"result":{"result":result}});
                    write
                        .write_all(format!("{answer}\n").as_bytes())
                        .await
                        .unwrap();
                    continue;
                }
                if response["id"] == id {
                    break (response, updates);
                }
                assert_eq!(response["method"], "session/update");
                updates.push(response["params"]["update"].clone());
            }
        };
        let (init, _) = request(
            1,
            "initialize",
            json!({"protocolVersion":1,"clientCapabilities":{}}),
        )
        .await;
        assert_eq!(init["result"]["agentCapabilities"]["loadSession"], true);
        let (foreign, _) = request(
            2,
            "session/new",
            json!({"cwd":cwd.parent(),"mcpServers":servers}),
        )
        .await;
        assert_eq!(foreign["error"]["code"], -32602);
        if let Some(session) = saved {
            let (load, updates) = request(
                3,
                "session/load",
                json!({"sessionId":session,"cwd":cwd,"mcpServers":servers}),
            )
            .await;
            assert!(load["error"].is_null(), "{load}");
            assert!(
                updates
                    .iter()
                    .any(|v| v["sessionUpdate"] == "user_message_chunk"
                        && v["content"]["text"] == "Hello fixture"),
                "{updates:?}"
            );
            assert!(updates
                .iter()
                .any(|v| v["sessionUpdate"] == "agent_message_chunk"
                    && v["content"]["text"] == "Hello from ACP"));
            session
        } else {
            let (created, _) =
                request(3, "session/new", json!({"cwd":cwd,"mcpServers":servers})).await;
            let id = created["result"]["sessionId"]
                .as_str()
                .unwrap_or_else(|| panic!("{created}"))
                .to_owned();
            let (turn, updates) = request(
                4,
                "session/prompt",
                json!({"sessionId":id,"prompt":[{"type":"text","text":"Hello fixture"}]}),
            )
            .await;
            assert_eq!(turn["result"]["stopReason"], "end_turn", "{turn}");
            assert!(updates
                .iter()
                .any(|v| v["content"]["text"] == "Hello from ACP"));
            if board {
                let kinds: Vec<_> = updates
                    .iter()
                    .map(|v| v["sessionUpdate"].as_str().unwrap())
                    .collect();
                assert_eq!(
                    kinds,
                    [
                        "agent_message_chunk",
                        "tool_call",
                        "tool_call_update",
                        "agent_message_chunk"
                    ],
                    "{updates:?}"
                );
                assert_eq!(updates[1]["toolCallId"], updates[2]["toolCallId"]);
                assert_eq!(updates[2]["status"], "completed");
            }
            id
        }
    };
    let (served, id) = tokio::join!(serve, drive);
    served.unwrap();
    id
}

#[test]
fn prompt_and_reopen_the_same_agent_session() {
    roundtrip(false);
}

#[test]
fn discovers_and_calls_the_session_board_over_acp() {
    roundtrip(true);
}

fn roundtrip(board: bool) {
    runtime().unwrap().block_on(async {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        let state = root.path().join("state");
        std::fs::create_dir(&workspace).unwrap();
        std::fs::create_dir(&state).unwrap();
        let url = fixture(board).await;
        let launch = || Launch {
            board,
            #[cfg(windows)]
            grant_root: None,
            workspace: workspace.clone(),
            state_dir: state.clone(),
            agent: crate::Agent::new("native-worker")
                .instructions("Answer briefly")
                .model("Fixture", "fixture"),
            provider: Provider {
                name: "Fixture".into(),
                api: crate::ModelApi::ChatCompletions,
                base_url: Some(url.clone()),
                key_env: None,
            },
        };
        // Each exchange starts and shuts down a separate embedded host. Give
        // session recovery a full deadline even when initial startup is slow.
        let deadline = std::time::Duration::from_secs(35);
        let id = tokio::time::timeout(deadline, exchange(launch(), None))
            .await
            .expect("ACP session creation and prompt timed out");
        let reopened = tokio::time::timeout(deadline, exchange(launch(), Some(id.clone())))
            .await
            .expect("ACP session reopen timed out");
        assert_eq!(reopened, id);
    });
}
