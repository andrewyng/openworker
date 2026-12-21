//! Typed web search with normalized, citable results.
use super::*;

pub fn configure(endpoint: impl Into<String>) -> Config {
    Config::new(Kind::WebSearch, endpoint)
}
pub type Client = WebSearch;
#[derive(Clone)]
pub struct WebSearch;
impl ServiceType for WebSearch {
    const KIND: Kind = Kind::WebSearch;
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SearchResult {
    pub title: String,
    pub url: String,
    pub snippet: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rank: Option<u32>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SearchResponse {
    pub provider: String,
    pub results: Vec<SearchResult>,
}
impl ServiceHandle<WebSearch> {
    pub async fn search(&self, query: &str) -> Result<SearchResponse> {
        let result = self.call("search", json!({"query":query})).await?;
        serde_json::from_value(result)
            .map_err(|_| Error::Remote("Invalid web search response".into()))
    }
}

pub(super) fn route(
    method: &str,
    input: &Value,
) -> anyhow::Result<(reqwest::Method, &'static str)> {
    anyhow::ensure!(
        method == "search"
            && input.as_object().is_some_and(|o| o.len() == 1)
            && input["query"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty() && s.len() <= 2000),
        "Invalid search request"
    );
    Ok((reqwest::Method::POST, "/search"))
}
pub(super) fn request(builder: reqwest::RequestBuilder, input: &Value) -> reqwest::RequestBuilder {
    builder.form(&[
        ("q", input["query"].as_str().unwrap_or_default()),
        ("format", "json"),
    ])
}
pub(super) fn normalize(raw: Value) -> anyhow::Result<Value> {
    let items = raw["results"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("Invalid search response"))?;
    let results = items
        .iter()
        .enumerate()
        .filter_map(|(i, item)| {
            let url = reqwest::Url::parse(item["url"].as_str()?).ok()?;
            let title = item["title"].as_str()?.trim();
            if title.is_empty()
                || !matches!(url.scheme(), "https" | "http")
                || !url.username().is_empty()
                || url.password().is_some()
            {
                return None;
            }
            let source = item["engine"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| url.host_str())?;
            Some(SearchResult {
                title: title.into(),
                url: url.as_str().into(),
                source: source.into(),
                snippet: item["content"].as_str().unwrap_or_default().into(),
                published_at: item["publishedDate"].as_str().map(String::from),
                rank: Some((i + 1) as u32),
            })
        })
        .take(20)
        .collect();
    Ok(json!(SearchResponse {
        provider: "searxng".into(),
        results
    }))
}
