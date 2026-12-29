//! The host declares one assignment-scoped MCP server on the ACP connection.
//! The sandbox receives no HTTP endpoint, Board credential, or host file path.
use super::{internal, invalid, s, Client, ConnectionTo, Endpoint, Error};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Descriptor {
    name: String,
    description: String,
    input_schema: Value,
}

async fn rpc(
    client: &ConnectionTo<Client>,
    server: &s::McpServerAcpId,
    method: &str,
    params: Value,
    session: Option<String>,
    call: Option<String>,
) -> agent_client_protocol::Result<Value> {
    let mut params = params
        .as_object()
        .cloned()
        .ok_or_else(|| invalid("Invalid MCP parameters"))?;
    params.insert("_meta".into(), json!({"io.modelcontextprotocol/protocolVersion":"2026-07-28",
        "io.modelcontextprotocol/clientCapabilities":{}, "io.modelcontextprotocol/clientInfo":{"name":"openworker","version":env!("CARGO_PKG_VERSION")}}));
    let request = s::MessageMcpRequest::new(
        server.clone(),
        call.clone()
            .unwrap_or_else(|| openworker_runtime::id("mcp")),
        method.to_owned(),
    )
    .params(params)
    .session_id(session.map(s::SessionId::new))
    .tool_call_id(call.map(s::ToolCallId::new));
    match client.send_request(request).block_task().await? {
        s::MessageMcpResponse::Result { result, .. } => Ok(result),
        _ => Err(Error::internal_error().data("Board rejected the MCP request")),
    }
}

impl Endpoint {
    pub(super) async fn prepare_agent(
        &self,
        servers: &[s::McpServer],
        client: &ConnectionTo<Client>,
    ) -> agent_client_protocol::Result<()> {
        let mut definition = self.definition.clone();
        if let [s::McpServer::Acp(server)] = servers {
            let listed = rpc(
                client,
                &server.server_id,
                "tools/list",
                json!({}),
                None,
                None,
            )
            .await?;
            let descriptors: Vec<Descriptor> = serde_json::from_value(listed["tools"].clone())
                .map_err(|_| invalid("Invalid Board tool descriptors"))?;
            if descriptors.len() > 64 || listed.get("nextCursor").is_some() {
                return Err(invalid("Unsupported Board catalog"));
            }
            let mut groups: BTreeMap<String, Vec<crate::Tool>> = BTreeMap::new();
            for desc in descriptors {
                let (group, name) = desc
                    .name
                    .split_once('_')
                    .ok_or_else(|| invalid("Invalid Board tool name"))?;
                if !matches!(group, "work" | "workspace" | "team" | "mailroom") {
                    return Err(invalid("Unknown Board tool namespace"));
                }
                let tool_name = desc.name.clone();
                let connection = client.clone();
                let server_id = server.server_id.clone();
                let tool = crate::Tool::new(name)
                    .description(desc.description)
                    .input_schema(desc.input_schema)
                    .handler(move |args, ctx| {
                        let client = connection.clone();
                        let server = server_id.clone();
                        let name = tool_name.clone();
                        async move {
                            let cancel = ctx.cancellation();
                            let request = rpc(
                                &client,
                                &server,
                                "tools/call",
                                json!({"name":name,"arguments":args}),
                                Some(ctx.session_id),
                                Some(ctx.call_id),
                            );
                            let result = tokio::select! {
                                _ = cancel.cancelled() => anyhow::bail!("Board call cancelled"),
                                outcome = request => outcome?,
                            };
                            let text = result["content"]
                                .as_array()
                                .and_then(|blocks| {
                                    blocks.iter().find(|block| block["type"] == "text")
                                })
                                .and_then(|block| block["text"].as_str())
                                .ok_or_else(|| anyhow::anyhow!("Missing Board result"))?;
                            Ok(serde_json::from_str(text)
                                .unwrap_or_else(|_| Value::String(text.to_owned())))
                        }
                    });
                definition = definition.tool(format!("{group}.{name}"));
                groups.entry(group.to_owned()).or_default().push(tool);
            }
            for (namespace, tools) in groups {
                self.harness
                    .register_tools(&namespace, tools)
                    .await
                    .map_err(internal)?;
            }
        }
        self.harness
            .create_agent(definition)
            .await
            .map_err(internal)?;
        Ok(())
    }
}
