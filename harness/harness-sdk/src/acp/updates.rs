//! Map committed, public activity for the bound agent to ACP notifications.
use agent_client_protocol::v1::schema as s;
use serde_json::Value;

pub(super) fn from_journal(
    item: &Value,
    session: &str,
    last_message: &mut Option<String>,
) -> Option<s::SessionUpdate> {
    let event = &item["event"];
    if event["session_id"].as_str()? != session {
        return None;
    }
    let data = &event["data"];
    let summary = &item["summary"];
    match event["type"].as_str()? {
        "assistant_message" => {
            let text = data["messages"]
                .as_array()?
                .iter()
                .filter(|message| message["role"] == "assistant")
                .flat_map(|message| message["content"].as_array().into_iter().flatten())
                .filter(|part| part["type"] == "output_text")
                .filter_map(|part| part["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            if text.is_empty() {
                return None;
            }
            *last_message = Some(text.clone());
            Some(s::SessionUpdate::AgentMessageChunk(s::ContentChunk::new(
                s::ContentBlock::Text(s::TextContent::new(text)),
            )))
        }
        "tool_started" => {
            let id = summary["call_id"].as_str()?;
            let title = summary["qualified_name"]
                .as_str()
                .or_else(|| summary["tool"].as_str())?;
            let mut call =
                s::ToolCall::new(id.to_owned(), title).status(s::ToolCallStatus::InProgress);
            // Only routing/display fields. Never forward written content or tool output.
            if let Some(args) = summary["arguments"].as_object() {
                let display: serde_json::Map<_, _> = [
                    "id",
                    "source",
                    "ticket",
                    "path",
                    "file_path",
                    "command",
                    "name",
                ]
                .into_iter()
                .filter_map(|k| {
                    Some((
                        k.to_owned(),
                        Value::String(args.get(k)?.as_str()?.to_owned()),
                    ))
                })
                .collect();
                call = call.raw_input(Value::Object(display));
            }
            Some(s::SessionUpdate::ToolCall(call))
        }
        "tool_finished" => {
            let fields = s::ToolCallUpdateFields::new().status(
                if data["executed"] == false || data["result"]["isError"] == true {
                    s::ToolCallStatus::Failed
                } else {
                    s::ToolCallStatus::Completed
                },
            );
            Some(s::SessionUpdate::ToolCallUpdate(s::ToolCallUpdate::new(
                summary["call_id"].as_str()?.to_owned(),
                fields,
            )))
        }
        _ => None,
    }
}
