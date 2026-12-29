//! Explicit application calls to a PII endpoint.
use super::*;

pub fn configure(endpoint: impl Into<String>) -> Config {
    Config::new(Kind::Pii, endpoint)
}
pub type Client = Pii;
#[derive(Clone)]
pub struct Pii;
impl ServiceType for Pii {
    const KIND: Kind = Kind::Pii;
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PiiSpan {
    pub entity_type: String,
    pub start: u32,
    pub end: u32,
    pub score: Option<f64>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Detection {
    pub spans: Vec<PiiSpan>,
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Transform {
    pub text: String,
    pub changed: bool,
    pub entity_counts: BTreeMap<String, u64>,
    pub replacement_count: u64,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PiiContext {
    pub sandbox_id: String,
    pub session_id: String,
}
impl ServiceHandle<Pii> {
    pub async fn detect(&self, text: &str, language: &str) -> Result<Detection> {
        let result = self
            .call("detect", json!({"text":text,"language":language}))
            .await?;
        serde_json::from_value(result).map_err(|_| Error::Remote("Invalid PII detection".into()))
    }
    pub async fn mask(&self, text: &str, language: &str, context: PiiContext) -> Result<Transform> {
        let result = self
            .call(
                "mask",
                json!({"text":text,"language":language,"context":context}),
            )
            .await?;
        serde_json::from_value(result)
            .map_err(|_| Error::Remote("Invalid PII transformation".into()))
    }
    pub async fn unmask(&self, text: &str, context: PiiContext) -> Result<Transform> {
        let result = self
            .call("unmask", json!({"text":text,"context":context}))
            .await?;
        serde_json::from_value(result)
            .map_err(|_| Error::Remote("Invalid PII transformation".into()))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Capabilities {
    pub implementation: String,
    pub version: String,
    pub languages: Vec<String>,
    pub entities_by_language: BTreeMap<String, Vec<String>>,
    pub pseudonym_formats: Vec<String>,
    pub entity_policies: BTreeMap<String, EntityPolicy>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EntityPolicy {
    pub restore: bool,
    pub operator: String,
    pub params: BTreeMap<String, PolicyValue>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PolicyValue {
    Bool(bool),
    Text(String),
}

impl ServiceHandle<Pii> {
    pub async fn capabilities(&self) -> Result<Capabilities> {
        serde_json::from_value(self.call("capabilities", json!({})).await?)
            .map_err(|_| Error::Remote("Invalid PII capabilities".into()))
    }
    pub async fn ready(&self) -> Result<()> {
        self.call("ready", json!({})).await.map(|_| ())
    }
    pub async fn live(&self) -> Result<()> {
        self.call("live", json!({})).await.map(|_| ())
    }
}

fn valid_scope(v: &str) -> bool {
    (1..=128).contains(&v.len())
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}
pub(super) fn route(
    method: &str,
    input: &Value,
) -> anyhow::Result<(reqwest::Method, &'static str)> {
    use anyhow::ensure;
    let fields = input
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("Invalid PII input"))?;
    let path = match method {
        "live" if fields.is_empty() => return Ok((reqwest::Method::GET, "/health/live")),
        "ready" if fields.is_empty() => return Ok((reqwest::Method::GET, "/health/ready")),
        "capabilities" if fields.is_empty() => {
            return Ok((reqwest::Method::GET, "/v1/capabilities"))
        }
        "detect" if fields.len() == 2 => "/v1/analyze",
        "mask" if fields.len() == 3 => "/v1/anonymize",
        "unmask" if fields.len() == 2 => "/v1/deanonymize",
        _ => anyhow::bail!("Invalid PII request"),
    };
    ensure!(input["text"].is_string(), "Invalid document");
    if method != "unmask" {
        ensure!(
            input["language"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty() && s.len() <= 32),
            "Invalid language"
        );
    }
    if method != "detect" {
        ensure!(input["context"].is_object(), "Missing PII context");
        let ctx: PiiContext = serde_json::from_value(input["context"].clone())
            .map_err(|_| anyhow::anyhow!("Invalid PII context"))?;
        ensure!(
            valid_scope(&ctx.sandbox_id) && valid_scope(&ctx.session_id),
            "Invalid PII scope"
        );
    }
    Ok((reqwest::Method::POST, path))
}

pub(super) fn normalize(method: &str, input: &Value, raw: Value) -> anyhow::Result<Value> {
    use anyhow::ensure;
    let invalid = |_| anyhow::anyhow!("Invalid PII response");
    let text = input["text"].as_str().unwrap_or_default();
    Ok(match method {
        "live" | "ready" => {
            ensure!(raw["status"] == method, "PII service unhealthy");
            json!({})
        }
        "capabilities" => json!(serde_json::from_value::<Capabilities>(raw).map_err(invalid)?),
        "detect" => {
            let len = text.chars().count();
            ensure!(
                raw["spans"]
                    .as_array()
                    .is_some_and(|v| v.iter().all(Value::is_object)),
                "Invalid detection"
            );
            let detection: Detection = serde_json::from_value(raw).map_err(invalid)?;
            ensure!(
                detection
                    .spans
                    .iter()
                    .all(|s| !s.entity_type.trim().is_empty()
                        && s.start < s.end
                        && s.end as usize <= len
                        && s.score.is_none_or(|v| (0.0..=1.0).contains(&v))),
                "Invalid detection"
            );
            json!(detection)
        }
        "mask" | "unmask" => {
            let result: Transform = serde_json::from_value(raw).map_err(invalid)?;
            let total = result.entity_counts.values().try_fold(0u64, |n, &v| {
                if v > 0 {
                    n.checked_add(v)
                } else {
                    None
                }
            });
            ensure!(
                total == Some(result.replacement_count) && result.changed == (result.text != text),
                "Invalid PII transformation"
            );
            json!(result)
        }
        _ => anyhow::bail!("Unknown PII method"),
    })
}
