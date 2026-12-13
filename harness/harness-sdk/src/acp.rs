//! ACP v1 frontend for one embedded agent in one launcher-owned workspace.
use crate::{
    agents::{InterruptionKind, Response, RunStatus},
    ApprovalDecision, Harness, ModelProvider, Session,
};
use agent_client_protocol::{
    v1::{schema as s, ConnectionTo},
    Agent as AcpAgent, Client, Error, Stdio,
};
use anyhow::{ensure, Result};
use serde::Deserialize;
use std::{path::PathBuf, sync::Arc};
use tokio::sync::{Mutex, OnceCell};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Launch {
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

struct Endpoint {
    harness: Harness,
    workspace: PathBuf,
    agent: String,
    session: OnceCell<Session>,
    turn: Mutex<()>,
}

impl Endpoint {
    async fn open(
        &self,
        r: s::NewSessionRequest,
    ) -> agent_client_protocol::Result<s::NewSessionResponse> {
        if !r.cwd.is_absolute()
            || r.cwd.canonicalize().ok().as_ref() != Some(&self.workspace)
            || !r.mcp_servers.is_empty()
            || !r.additional_directories.is_empty()
            || r.system_prompt.is_some()
        {
            return Err(invalid(
                "Session must use the configured workspace and tools",
            ));
        }
        let initializing = self.turn.try_lock().map_err(|_| invalid("Session busy"))?;
        if self.session.initialized() {
            return Err(invalid("Session already bound"));
        }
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
        let mut result = session.run(&text).await.map_err(internal)?;
        while result.status == RunStatus::Interrupted {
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
            result = session.resume().await.map_err(internal)?;
        }
        match result.status {
            RunStatus::Completed => {
                if let Some(text) = result.final_output {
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

pub(crate) async fn serve(
    launch: Launch,
    registry: crate::ToolRegistry,
    integrations: crate::integrations::Registry,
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
        .agent(launch.agent)
        .embedded()
        .await?;
    let endpoint = Arc::new(Endpoint {
        harness,
        workspace,
        agent,
        session: OnceCell::new(),
        turn: Mutex::new(()),
    });
    let new = endpoint.clone();
    let prompt = endpoint.clone();
    let cancel = endpoint.clone();
    let served = AcpAgent
        .v1()
        .name("OpenWorker")
        .on_receive_request(
            async move |_: s::InitializeRequest, responder, _| {
                responder.respond(
                    s::InitializeResponse::new(agent_client_protocol::schema::ProtocolVersion::V1).agent_info(
                        s::Implementation::new("openworker-harness", env!("CARGO_PKG_VERSION")),
                    ),
                )
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |r: s::NewSessionRequest, responder, _| {
                responder.respond_with_result(new.open(r).await)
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
        .connect_to(Stdio::new())
        .await;
    let stopped = endpoint.harness.shutdown().await;
    served?;
    stopped?;
    Ok(())
}
