//! Native Gemini streamGenerateContent transport. The shared history projection
//! binds opaque thought signatures to this model and connection.
use crate::provider::{Completion, Error, Failure, StreamDecoder};
use serde_json::{json, Value};
use std::collections::HashMap;

fn invalid() -> Error {
    Error::new(Failure::InvalidResponse).with_code("invalid_gemini_response")
}
fn bad_history() -> Error {
    Error::new(Failure::Configuration).with_code("invalid_gemini_history")
}

pub(crate) fn endpoint(base: &str, model: &str) -> anyhow::Result<String> {
    let model = model.strip_prefix("models/").unwrap_or(model);
    anyhow::ensure!(
        !model.is_empty()
            && model.len() <= 200
            && model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
            && model != "."
            && model != "..",
        "Invalid Gemini model ID"
    );
    Ok(format!(
        "{base}/models/{model}:streamGenerateContent?alt=sse"
    ))
}
fn parts(content: &Value) -> Result<Vec<Value>, Error> {
    if let Some(text) = content.as_str() {
        return Ok(vec![json!({"text":text})]);
    }
    if content.is_null() {
        return Ok(vec![]);
    }
    content
        .as_array()
        .ok_or_else(bad_history)?
        .iter()
        .map(|block| {
            if block["type"] == "text" {
                return Ok(json!({"text":block["text"].as_str().ok_or_else(bad_history)?}));
            }
            let data = match block["type"].as_str() {
                Some("image_url") => block["image_url"]["url"].as_str(),
                Some("file") => block["file"]["file_data"].as_str(),
                _ => None,
            }
            .ok_or_else(bad_history)?;
            let (mime, bytes) = data
                .strip_prefix("data:")
                .and_then(|s| s.split_once(";base64,"))
                .ok_or_else(bad_history)?;
            Ok(json!({"inlineData":{"mimeType":mime,"data":bytes}}))
        })
        .collect()
}
pub(crate) fn body(request: &Value) -> Result<Value, Error> {
    let mut contents: Vec<Value> = Vec::new();
    let mut names = HashMap::new();
    let mut result = json!({"generationConfig":{"maxOutputTokens":request["max_tokens"]}});
    for message in request["messages"].as_array().ok_or_else(bad_history)? {
        let role = message["role"].as_str().ok_or_else(bad_history)?;
        if role == "system" {
            result["systemInstruction"] = json!({"parts":parts(&message["content"])?});
            continue;
        }
        let mut chunks = parts(&message["content"])?;
        if role == "tool" {
            let id = message["tool_call_id"].as_str().ok_or_else(bad_history)?;
            let name = names.remove(id).ok_or_else(bad_history)?;
            let text = chunks
                .iter()
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            chunks.retain(|p| p.get("inlineData").is_some());
            let mut response = json!({"name":name,"response":{"output":text}});
            if let Some(native) = id.strip_prefix("gemini_id_") {
                response["id"] = json!(native);
            }
            if !chunks.is_empty() {
                response["parts"] = json!(chunks);
            }
            chunks = vec![json!({"functionResponse":response})];
        } else {
            if let Some(sig) = message["extra_content"]["google"]["thought_signature"].as_str() {
                if chunks.is_empty() {
                    chunks.push(json!({"text":""}));
                }
                chunks.last_mut().unwrap()["thoughtSignature"] = json!(sig);
            }
            for call in message["tool_calls"].as_array().into_iter().flatten() {
                let name = call["function"]["name"].as_str().ok_or_else(bad_history)?;
                names.insert(call["id"].as_str().ok_or_else(bad_history)?, name);
                let args: Value = serde_json::from_str(
                    call["function"]["arguments"]
                        .as_str()
                        .ok_or_else(bad_history)?,
                )
                .map_err(|_| bad_history())?;
                let mut part = json!({"functionCall":{"name":name,"args":args}});
                if let Some(native) = call["id"]
                    .as_str()
                    .and_then(|id| id.strip_prefix("gemini_id_"))
                {
                    part["functionCall"]["id"] = json!(native);
                }
                if let Some(sig) = call["extra_content"]["google"]["thought_signature"].as_str() {
                    part["thoughtSignature"] = json!(sig);
                }
                chunks.push(part);
            }
        }
        let role = if role == "assistant" { "model" } else { "user" };
        if contents.last().is_some_and(|m| m["role"] == role) {
            contents.last_mut().unwrap()["parts"]
                .as_array_mut()
                .unwrap()
                .extend(chunks);
        } else {
            contents.push(json!({"role":role,"parts":chunks}));
        }
    }
    result["contents"] = json!(contents);
    if let Some(tools) = request["tools"].as_array() {
        let declarations:Vec<_>=tools.iter().map(|t|{let f=&t["function"];json!({"name":f["name"],"description":f["description"],"parametersJsonSchema":f["parameters"]})}).collect();
        result["tools"] = json!([{"functionDeclarations":declarations}]);
    }
    if let Some(schema) = request["response_format"]["json_schema"].get("schema") {
        result["generationConfig"]["responseMimeType"] = json!("application/json");
        result["generationConfig"]["responseJsonSchema"] = schema.clone();
    }
    Ok(result)
}
pub(crate) struct Decoder {
    inner: crate::chat_completions::Decoder,
    calls: usize,
    stopped: bool,
}
impl Decoder {
    pub fn new(binding: String) -> Self {
        Self {
            inner: crate::chat_completions::Decoder::with_binding(binding, true),
            calls: 0,
            stopped: false,
        }
    }
}
impl StreamDecoder for Decoder {
    fn google_api_key(&self) -> bool {
        true
    }
    fn usage_report(&self) -> Option<crate::telemetry::TokenUsage> {
        self.inner.usage_report()
    }
    fn output_started(&self) -> bool {
        self.inner.output_started()
    }
    fn event(&mut self, event: &Value) -> Result<Option<String>, Error> {
        if event["error"].is_object() {
            return Err(invalid());
        }
        if event["promptFeedback"]["blockReason"].is_string() {
            return Err(Error::new(Failure::SafetyBlocked));
        }
        let mut packet = json!({"choices":[]});
        if let Some(u) = event["usageMetadata"].as_object() {
            if let (Some(input), Some(output)) = (
                u.get("promptTokenCount").and_then(Value::as_u64),
                u.get("candidatesTokenCount").and_then(Value::as_u64),
            ) {
                let thought = u
                    .get("thoughtsTokenCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                packet["usage"] = json!({"prompt_tokens":input,"completion_tokens":output.saturating_add(thought),"completion_tokens_details":{"reasoning_tokens":thought},"prompt_tokens_details":{"cached_tokens":u.get("cachedContentTokenCount").and_then(Value::as_u64).unwrap_or(0)}});
            }
        }
        let candidates = event["candidates"].as_array();
        if candidates.is_none_or(Vec::is_empty) {
            return if packet.get("usage").is_some() {
                self.inner.event(&packet)
            } else {
                Err(invalid())
            };
        }
        let candidates = candidates.unwrap();
        if self.stopped || candidates.len() != 1 {
            return Err(invalid());
        }
        let c = &candidates[0];
        let mut text = String::new();
        let mut tools = Vec::new();
        let mut delta = json!({});
        for p in c["content"]["parts"].as_array().into_iter().flatten() {
            if p["thought"] == true {
                continue;
            }
            if let Some(t) = p["text"].as_str() {
                text.push_str(t);
            }
            if let Some(call) = p["functionCall"].as_object() {
                let name = call
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or_else(invalid)?;
                let args = call.get("args").cloned().unwrap_or_else(|| json!({}));
                if !args.is_object() {
                    return Err(invalid());
                }
                let id = match call.get("id") {
                    None => crate::id("gemini_call"),
                    Some(v) => {
                        let id = v
                            .as_str()
                            .filter(|s| {
                                !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control)
                            })
                            .ok_or_else(invalid)?;
                        format!("gemini_id_{id}")
                    }
                };
                let mut tool = json!({"index":self.calls,"id":id,"type":"function","function":{"name":name,"arguments":args.to_string()}});
                if let Some(sig) = p.get("thoughtSignature") {
                    tool["extra_content"] = json!({"google":{"thought_signature":sig}});
                }
                tools.push(tool);
                self.calls += 1;
            } else if let Some(sig) = p.get("thoughtSignature") {
                delta["extra_content"] = json!({"google":{"thought_signature":sig}});
            }
        }
        if !text.is_empty() {
            delta["content"] = json!(text)
        }
        if !tools.is_empty() {
            delta["tool_calls"] = json!(tools)
        }
        let finish = match c["finishReason"].as_str() {
            None => Value::Null,
            Some("STOP") => {
                self.stopped = true;
                json!(if self.calls > 0 { "tool_calls" } else { "stop" })
            }
            Some("MAX_TOKENS") => return Err(Error::new(Failure::Truncated)),
            Some("SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT" | "SPII") => {
                return Err(Error::new(Failure::SafetyBlocked))
            }
            Some(_) => return Err(invalid()),
        };
        packet["choices"] = json!([{"index":0,"delta":delta,"finish_reason":finish}]);
        self.inner.event(&packet)
    }
    fn finish(mut self) -> Result<Completion, Error> {
        if !self.stopped {
            return Err(Error::new(Failure::IncompleteStream));
        }
        self.inner.done()?;
        self.inner.finish()
    }
}
