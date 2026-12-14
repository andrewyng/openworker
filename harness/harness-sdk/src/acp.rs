//! ACP v1 frontend for one embedded agent in one launcher-owned workspace.
use crate::{
    agents::{InterruptionKind, Response, RunStatus},
    ApprovalDecision, Harness, ModelProvider, Session,
};
use agent_client_protocol::{
    v1::{schema as s, ConnectionTo},
    Agent as AcpAgent, Client, Error,
};
use anyhow::{ensure, Result};
use serde::Deserialize;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::sync::{Mutex, OnceCell};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Launch {
    #[serde(default)]
    pub board: bool,
    #[cfg(windows)]
    #[serde(default)]
    pub grant_root: Option<PathBuf>,
    pub workspace: PathBuf,
    pub state_dir: PathBuf,
    pub agent: crate::Agent,
    provider: Provider,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Provider {
    name: String,
    api: crate::ModelApi,
    base_url: Option<String>,
    key_env: Option<String>,
}

fn internal(_: crate::Error) -> Error {
    Error::internal_error()
        .data("Harness operation failed; inspect the saved session before retrying")
}
fn invalid(message: &'static str) -> Error {
    Error::invalid_params().data(message)
}

mod board;
mod updates;
struct Endpoint {
    board: bool,
    definition: crate::Agent,
    harness: Harness,
    workspace: PathBuf,
    agent: String,
    session: OnceCell<Session>,
    turn: Mutex<()>,
}

impl Endpoint {
    fn check_workspace(
        &self,
        cwd: &Path,
        additional: &[PathBuf],
        mcp: &[s::McpServer],
        system: Option<&s::SystemPrompt>,
    ) -> agent_client_protocol::Result<()> {
        if !cwd.is_absolute()
            || cwd.canonicalize().ok().as_ref() != Some(&self.workspace)
            || !additional.is_empty()
            || !(if self.board {
                matches!(mcp, [s::McpServer::Acp(server)] if server.name == "openworker")
            } else {
                mcp.is_empty()
            })
            || system.is_some()
        {
            return Err(invalid(
                "Session must use the configured workspace and tools",
            ));
        }
        Ok(())
    }
    async fn open(
        &self,
        r: s::NewSessionRequest,
        client: ConnectionTo<Client>,
    ) -> agent_client_protocol::Result<s::NewSessionResponse> {
        self.check_workspace(
            &r.cwd,
            &r.additional_directories,
            &r.mcp_servers,
            r.system_prompt.as_ref(),
        )?;
        let initializing = self.turn.try_lock().map_err(|_| invalid("Session busy"))?;
        if self.session.initialized() {
            return Err(invalid("Session already bound"));
        }
        self.prepare_agent(&r.mcp_servers, &client).await?;
        let session = self
            .harness
            .session(&self.agent, &self.workspace)
            .await
            .map_err(internal)?;
        let id = session.id().to_owned();
        self.session
            .set(session)
            .map_err(|_| invalid("Session already bound"))?;
        drop(initializing);
        Ok(s::NewSessionResponse::new(id))
    }

    async fn load(
        &self,
        request: s::LoadSessionRequest,
        client: ConnectionTo<Client>,
    ) -> agent_client_protocol::Result<s::LoadSessionResponse> {
        self.check_workspace(
            &request.cwd,
            &request.additional_directories,
            &request.mcp_servers,
            request.system_prompt.as_ref(),
        )?;
        let _guard = self.turn.try_lock().map_err(|_| invalid("Session busy"))?;
        if self.session.initialized() {
            return Err(invalid("Session already bound"));
        }
        self.prepare_agent(&request.mcp_servers, &client).await?;
        let id = request.session_id.to_string();
        let missing = || Error::from(s::Error::session_not_found(request.session_id.clone()));
        let saved = self
            .harness
            .client()
            .snapshot(&id)
            .await
            .map_err(|_| missing())?;
        let identity = &saved["session"];
        if identity["coworker"].as_str() != Some(&self.agent)
            || identity["workspace"]
                .as_str()
                .and_then(|p| Path::new(p).canonicalize().ok())
                .as_ref()
                != Some(&self.workspace)
            || identity["closed"] == true
        {
            return Err(missing());
        }
        let session = self
            .harness
            .resume(crate::agents::SessionRef {
                session_id: id.clone(),
                agent: self.agent.clone(),
                team: None,
            })
            .await
            .map_err(internal)?;
        let mut cursor = 0;
        loop {
            let page = self
                .harness
                .client()
                .request(
                    "history/read",
                    serde_json::json!({"session_id":id,"after":cursor}),
                )
                .await
                .map_err(internal)?;
            for entry in page["items"].as_array().into_iter().flatten() {
                let item = &entry["item"];
                if !item["runtime_notice"].is_null() {
                    continue;
                }
                let role = item["role"].as_str();
                let text = match &item["content"] {
                    serde_json::Value::String(text) => text.clone(),
                    serde_json::Value::Array(parts) => parts
                        .iter()
                        .filter_map(|p| p["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n"),
                    _ => continue,
                };
                let chunk = s::ContentChunk::new(s::ContentBlock::Text(s::TextContent::new(text)));
                let update = match role {
                    Some("user") => s::SessionUpdate::UserMessageChunk(chunk),
                    Some("assistant") => s::SessionUpdate::AgentMessageChunk(chunk),
                    _ => continue,
                };
                client.send_notification(s::SessionNotification::new(
                    request.session_id.clone(),
                    update,
                ))?;
            }
            if page["has_more"] != true {
                break;
            }
            cursor = page["cursor"]
                .as_u64()
                .filter(|next| *next > cursor)
                .ok_or_else(|| Error::internal_error().data("Invalid history cursor"))?;
        }
        self.session
            .set(session)
            .map_err(|_| invalid("Session already bound"))?;
        Ok(s::LoadSessionResponse::new())
    }

    fn bound(&self, id: &s::SessionId) -> agent_client_protocol::Result<&Session> {
        self.session
            .get()
            .filter(|session| session.id() == id.0.as_ref())
            .ok_or_else(|| s::Error::session_not_found(id.clone()).into())
    }

    async fn prompt(
        &self,
        request: s::PromptRequest,
        client: ConnectionTo<Client>,
    ) -> agent_client_protocol::Result<s::PromptResponse> {
        let session = self.bound(&request.session_id)?;
        let _guard = self.turn.try_lock().map_err(|_| invalid("Session busy"))?;
        let text = request
            .prompt
            .into_iter()
            .map(|block| match block {
                s::ContentBlock::Text(t) => Ok(t.text),
                _ => Err(invalid("Expected a text prompt")),
            })
            .collect::<agent_client_protocol::Result<Vec<_>>>()?
            .join("\n");
        if text.trim().is_empty() {
            return Err(invalid("Empty prompt"));
        }
        let instructions = request
            .meta
            .as_ref()
            .filter(|_| self.board)
            .and_then(|m| m.get("openworkerInstructions"))
            .and_then(|v| v.as_str())
            .map(str::to_owned);
        let options = crate::TurnOptions {
            instruction_addendum: instructions,
            ..Default::default()
        };
        let run = session
            .send_with_options(&text, options)
            .await
            .map_err(internal)?;
        let mut cursors = serde_json::json!(run.checkpoint().cursors);
        let mut last_message = None;
        let result = loop {
            let page = self
                .harness
                .client()
                .request(
                    "run/wait",
                    serde_json::json!({
                        "session_id":session.id(), "submission_id":run.id(), "cursors":cursors,
                        "wait_ms":1000, "max_events":128
                    }),
                )
                .await
                .map_err(internal)?;
            for item in page["events"].as_array().into_iter().flatten() {
                if let Some(update) = updates::from_journal(item, session.id(), &mut last_message) {
                    client.send_notification(s::SessionNotification::new(
                        request.session_id.clone(),
                        update,
                    ))?;
                }
            }
            cursors = page["cursors"].clone();
            if page["status"] == "running" || page["more_events"] == true {
                continue;
            }
            let result = crate::agents::RunResult::from_wire(&page);
            if result.status != RunStatus::Interrupted {
                break result;
            }
            if result.interruptions.is_empty() {
                return Err(
                    Error::internal_error().data("Turn interrupted without an actionable request")
                );
            }
            for interruption in &result.interruptions {
                let InterruptionKind::Approval {
                    tool, arguments, ..
                } = &interruption.kind
                else {
                    return Err(Error::internal_error()
                        .data("Turn requires operator input in the saved session"));
                };
                let call = s::ToolCallUpdate::new(
                    interruption.id.clone(),
                    s::ToolCallUpdateFields::new()
                        .title(tool.clone())
                        .raw_input(arguments.clone()),
                );
                let options = vec![
                    s::PermissionOption::new(
                        "allow",
                        "Allow once",
                        s::PermissionOptionKind::AllowOnce,
                    ),
                    s::PermissionOption::new(
                        "deny",
                        "Don't allow",
                        s::PermissionOptionKind::RejectOnce,
                    ),
                ];
                let answer = client
                    .send_request(s::RequestPermissionRequest::new(
                        request.session_id.clone(),
                        call,
                        options,
                    ))
                    .block_task()
                    .await?;
                let response = match answer.outcome {
                    s::RequestPermissionOutcome::Selected(choice)
                        if choice.option_id.0.as_ref() == "allow" =>
                    {
                        Response::Approve(ApprovalDecision::Once)
                    }
                    s::RequestPermissionOutcome::Selected(choice)
                        if choice.option_id.0.as_ref() == "deny" =>
                    {
                        Response::Deny
                    }
                    _ => {
                        session.cancel().await.map_err(internal)?;
                        return Ok(s::PromptResponse::new(s::StopReason::Cancelled));
                    }
                };
                session
                    .respond(interruption, response)
                    .await
                    .map_err(internal)?;
            }
        };
        match result.status {
            RunStatus::Completed => {
                if let Some(text) = result
                    .final_output
                    .filter(|s| Some(s) != last_message.as_ref())
                {
                    client.send_notification(s::SessionNotification::new(
                        request.session_id,
                        s::SessionUpdate::AgentMessageChunk(s::ContentChunk::new(
                            s::ContentBlock::Text(s::TextContent::new(text)),
                        )),
                    ))?;
                }
                Ok(s::PromptResponse::new(s::StopReason::EndTurn))
            }
            RunStatus::Cancelled => Ok(s::PromptResponse::new(s::StopReason::Cancelled)),
            _ => Err(Error::internal_error().data("Turn failed; inspect the saved session")),
        }
    }
}

pub(crate) fn runtime() -> std::io::Result<tokio::runtime::Runtime> {
    // A worker polls both the embedded provider transport and the ACP dispatcher.
    // The full HTTP/TLS polling stack can exceed Tokio's 2 MiB debug default.
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_stack_size(8 * 1024 * 1024)
        .enable_all()
        .build()
}

#[cfg(windows)]
pub(crate) async fn serve(
    launch: Launch,
    registry: crate::ToolRegistry,
    integrations: crate::integrations::Registry,
) -> Result<()> {
    serve_transport(
        launch,
        registry,
        integrations,
        agent_client_protocol::Stdio::new(),
    )
    .await
}
async fn serve_transport(
    launch: Launch,
    registry: crate::ToolRegistry,
    integrations: crate::integrations::Registry,
    transport: impl agent_client_protocol::ConnectTo<AcpAgent>,
) -> Result<()> {
    let workspace = launch.workspace.canonicalize()?;
    let state = launch.state_dir.canonicalize()?;
    ensure!(
        !workspace.starts_with(&state) && !state.starts_with(&workspace),
        "Separate workspace and state directories are required"
    );
    let mut provider = ModelProvider::new(launch.provider.name, launch.provider.api);
    if let Some(url) = launch.provider.base_url {
        provider = provider.base_url(url);
    }
    if let Some(key) = launch.provider.key_env {
        provider = provider.credentials(crate::Credentials::from_env(key).memory_only());
    }
    let agent = launch.agent.id().to_owned();
    let harness = Harness::builder()
        .state_dir(launch.state_dir)
        .executable(std::env::current_exe()?)
        .sandbox(crate::Sandbox::Off)
        .model_provider(provider)
        .tools(registry)
        .integration_registry(integrations)
        .embedded()
        .await?;
    let endpoint = Arc::new(Endpoint {
        harness,
        definition: launch.agent,
        board: launch.board,
        workspace,
        agent,
        session: OnceCell::new(),
        turn: Mutex::new(()),
    });
    let board = endpoint.board;
    let new = endpoint.clone();
    let load = endpoint.clone();
    let prompt = endpoint.clone();
    let cancel = endpoint.clone();
    let served = AcpAgent
        .v1()
        .name("OpenWorker")
        .on_receive_request(
            async move |_: s::InitializeRequest, responder, _| {
                responder.respond(
                    s::InitializeResponse::new(agent_client_protocol::schema::ProtocolVersion::V1)
                        .agent_capabilities(
                            s::AgentCapabilities::new()
                                .load_session(true)
                                .mcp_capabilities(s::McpCapabilities::new().acp(board)),
                        )
                        .agent_info(s::Implementation::new(
                            "openworker-harness",
                            env!("CARGO_PKG_VERSION"),
                        )),
                )
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |r: s::NewSessionRequest, responder, client: ConnectionTo<Client>| {
                let endpoint = new.clone();
                let channel = client.clone();
                client.spawn(async move {
                    responder.respond_with_result(endpoint.open(r, channel).await)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |r: s::LoadSessionRequest, responder, client: ConnectionTo<Client>| {
                let endpoint = load.clone();
                let channel = client.clone();
                client.spawn(async move {
                    responder.respond_with_result(endpoint.load(r, channel).await)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |r: s::PromptRequest, responder, conn: ConnectionTo<Client>| {
                let endpoint = prompt.clone();
                let channel = conn.clone();
                conn.spawn(async move {
                    responder.respond_with_result(endpoint.prompt(r, channel).await)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_notification(
            async move |r: s::CancelNotification, _| {
                cancel
                    .bound(&r.session_id)?
                    .cancel()
                    .await
                    .map_err(internal)
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_to(transport)
        .await;
    let stopped = endpoint.harness.shutdown().await;
    served?;
    stopped?;
    Ok(())
}

#[cfg(test)]
mod tests;
