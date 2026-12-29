//! Named application services installed on an owned harness.
use crate::{Error, HarnessClient, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap, marker::PhantomData, ops::Deref, path::PathBuf, sync::RwLock,
    time::Duration,
};

pub mod pii;
pub mod web_search;
pub use pii::{Detection, Pii, PiiContext, PiiSpan, Transform};
pub use web_search::{SearchResponse, SearchResult, WebSearch};

/// Owns the local host. Existing agent and session methods remain available.
pub struct OwnedHarness {
    harness: crate::agents::Harness,
}
impl OwnedHarness {
    pub(crate) fn new(harness: crate::agents::Harness) -> Self {
        Self { harness }
    }
    pub fn services(&self) -> OwnedServices {
        OwnedServices::new(self.harness.client().clone())
    }
}
impl Deref for OwnedHarness {
    type Target = crate::agents::Harness;
    fn deref(&self) -> &Self::Target {
        &self.harness
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Pii,
    WebSearch,
}

/// Host-side endpoint settings. Credentials are read from the host environment.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub kind: Kind,
    pub endpoint: String,
    pub credential_env: Option<String>,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
}
fn default_timeout_ms() -> u64 {
    15_000
}
impl Config {
    pub fn new(kind: Kind, endpoint: impl Into<String>) -> Self {
        Self {
            kind,
            endpoint: endpoint.into(),
            credential_env: None,
            timeout_ms: default_timeout_ms(),
        }
    }
    pub fn credential_env(mut self, name: impl Into<String>) -> Self {
        self.credential_env = Some(name.into());
        self
    }
    pub fn timeout(mut self, value: Duration) -> Self {
        self.timeout_ms = value.as_millis().min(u64::MAX as u128) as u64;
        self
    }
    pub fn validate(&self) -> Result<()> {
        let url = reqwest::Url::parse(&self.endpoint)
            .map_err(|_| Error::InvalidInput("Invalid service endpoint".into()))?;
        let local = url
            .host_str()
            .is_some_and(|host| matches!(host, "localhost" | "127.0.0.1" | "[::1]"));
        if self.endpoint.len() > 2048
            || self.endpoint.trim() != self.endpoint
            || url.host().is_none()
            || !matches!(url.scheme(), "https" | "http")
            || (url.scheme() == "http" && !local)
            || url.username() != ""
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || !(100..=25_000).contains(&self.timeout_ms)
            || self.credential_env.as_ref().is_some_and(|name| {
                name.is_empty()
                    || name.len() > 80
                    || !name
                        .bytes()
                        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
            })
        {
            return Err(Error::InvalidInput("Invalid service configuration".into()));
        }
        Ok(())
    }
}
fn id(value: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 80
        || !value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(Error::InvalidInput("Invalid service name".into()));
    }
    Ok(())
}

#[derive(Clone)]
enum Transport {
    Local(HarnessClient),
    Remote(crate::service::Service),
}
#[derive(Clone)]
pub struct Services {
    transport: Transport,
}
impl Services {
    pub(crate) fn new(client: HarnessClient) -> Self {
        Self {
            transport: Transport::Local(client),
        }
    }
    pub(crate) fn remote(client: crate::service::Service) -> Self {
        Self {
            transport: Transport::Remote(client),
        }
    }
    pub async fn get<T: ServiceType>(&self, name: &str) -> Result<ServiceHandle<T>> {
        id(name)?;
        let info = match &self.transport {
            Transport::Local(client) => {
                client.request("service/info", json!({"name":name})).await?
            }
            Transport::Remote(client) => client
                .json("GET", &format!("/v1/services/{name}"), None, None)
                .await
                .map_err(|e| Error::Remote(e.to_string()))?,
        };
        if info["kind"] != json!(T::KIND) {
            return Err(Error::Setup(
                "Service kind does not match the requested client".into(),
            ));
        }
        Ok(ServiceHandle {
            services: self.clone(),
            name: name.into(),
            marker: PhantomData,
        })
    }
}
pub trait ServiceType {
    const KIND: Kind;
}
#[derive(Clone)]
pub struct ServiceHandle<T> {
    services: Services,
    name: String,
    marker: PhantomData<T>,
}
impl<T> ServiceHandle<T> {
    pub fn name(&self) -> &str {
        &self.name
    }
    pub(crate) async fn call(&self, method: &str, input: Value) -> Result<Value> {
        match &self.services.transport {
            Transport::Local(client) => {
                client
                    .request(
                        "service/call",
                        json!({"name":self.name,"method":method,"input":input}),
                    )
                    .await
            }
            Transport::Remote(client) => client
                .json(
                    "POST",
                    &format!("/v1/services/{}/call", self.name),
                    Some(json!({"method":method,"input":input})),
                    None,
                )
                .await
                .map_err(|e| Error::Remote(e.to_string())),
        }
    }
}

#[derive(Clone)]
pub struct OwnedServices {
    client: HarnessClient,
}
impl OwnedServices {
    pub(crate) fn new(client: HarnessClient) -> Self {
        Self { client }
    }
    pub async fn configure(&self, name: &str, config: Config) -> Result<()> {
        id(name)?;
        config.validate()?;
        self.client
            .owner_request("service/configure", json!({"name":name,"config":config}))
            .await?;
        Ok(())
    }
    pub fn clients(&self) -> Services {
        Services::new(self.client.clone())
    }
    pub async fn get<T: ServiceType>(&self, name: &str) -> Result<ServiceHandle<T>> {
        self.clients().get(name).await
    }
}

/// Loaded by the host. Serve exposes only lookup and invocation.
pub struct HostServices {
    client: reqwest::Client,
    slots: tokio::sync::Semaphore,
    configured: RwLock<BTreeMap<String, Config>>,
    path: Option<PathBuf>,
}
impl HostServices {
    /// Fixed operation names for tracing. Caller strings must never become span labels.
    pub fn operation(method: &str) -> &'static str {
        match method {
            "detect" => "pii.detect",
            "mask" => "pii.mask",
            "unmask" => "pii.unmask",
            "ready" => "pii.ready",
            "live" => "pii.live",
            "capabilities" => "pii.capabilities",
            "search" => "web_search.search",
            _ => "unknown",
        }
    }
    pub(crate) fn open(state_dir: &std::path::Path) -> anyhow::Result<Self> {
        let path = state_dir.join("application-services.json");
        let configured = match std::fs::symlink_metadata(&path) {
            Ok(_) => Self::read(&path)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => return Err(e.into()),
        };
        Self::build(configured, Some(path))
    }

    /// A Serve configuration is an authoritative snapshot, never merged into saved state.
    pub fn from_file(path: Option<&std::path::Path>) -> anyhow::Result<Self> {
        Self::build(path.map(Self::read).transpose()?.unwrap_or_default(), None)
    }
    fn read(path: &std::path::Path) -> anyhow::Result<BTreeMap<String, Config>> {
        let meta = std::fs::symlink_metadata(path)?;
        anyhow::ensure!(
            meta.is_file() && meta.len() <= 32_000,
            "Invalid service configuration file"
        );
        let entries: BTreeMap<String, Config> = serde_json::from_slice(&std::fs::read(path)?)
            .map_err(|_| anyhow::anyhow!("Invalid service configuration"))?;
        anyhow::ensure!(entries.len() <= 32, "Too many application services");
        for (name, config) in &entries {
            id(name)?;
            config.validate()?;
        }
        Ok(entries)
    }
    fn build(configured: BTreeMap<String, Config>, path: Option<PathBuf>) -> anyhow::Result<Self> {
        Ok(Self {
            configured: RwLock::new(configured),
            path,
            slots: tokio::sync::Semaphore::new(32),
            client: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(3))
                .build()?,
        })
    }
    pub(crate) fn configure(&self, name: &str, config: Config) -> anyhow::Result<()> {
        let path = self
            .path
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("Read-only service registry"))?;
        id(name)?;
        config.validate()?;
        let mut configured = self.configured.write().unwrap();
        anyhow::ensure!(
            configured.contains_key(name) || configured.len() < 32,
            "Too many application services"
        );
        if let Some(old) = configured.get(name) {
            anyhow::ensure!(old.kind == config.kind, "Service kind cannot change");
            if old == &config {
                return Ok(());
            }
        }
        let mut next = configured.clone();
        next.insert(name.into(), config);
        let bytes = serde_json::to_vec(&next)?;
        anyhow::ensure!(
            bytes.len() <= 32_000,
            "Application service configuration too large"
        );
        let temp = path.with_extension(format!("{}.tmp", openworker_runtime::id("config")));
        let result = (|| -> anyhow::Result<()> {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&temp)?;
            use std::io::Write;
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&temp, path)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        result?;
        *configured = next;
        Ok(())
    }
    pub fn info(&self, name: &str) -> anyhow::Result<Value> {
        let config = self
            .configured
            .read()
            .unwrap()
            .get(name)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("Service not configured"))?;
        Ok(json!({"name":name,"kind":config.kind}))
    }
    pub async fn call(&self, name: &str, method: &str, input: &Value) -> anyhow::Result<Value> {
        let config = self
            .configured
            .read()
            .unwrap()
            .get(name)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("Service not configured"))?;
        let _slot = self
            .slots
            .try_acquire()
            .map_err(|_| anyhow::anyhow!("Service busy"))?;
        anyhow::ensure!(
            input.is_object() && input.to_string().len() <= 64_000,
            "Invalid service input"
        );
        let mut endpoint = reqwest::Url::parse(&config.endpoint)?;
        let (verb, path) = match config.kind {
            Kind::Pii => pii::route(method, input)?,
            Kind::WebSearch => web_search::route(method, input)?,
        };
        endpoint.set_path(&format!(
            "{}{}",
            endpoint.path().trim_end_matches('/'),
            path
        ));
        let mut request = self.client.request(verb, endpoint);
        if let Some(name) = config.credential_env {
            let token = zeroize::Zeroizing::new(
                std::env::var(name)
                    .map_err(|_| anyhow::anyhow!("Service credential unavailable"))?,
            );
            anyhow::ensure!(!token.trim().is_empty(), "Service credential unavailable");
            request = request.bearer_auth(token.as_str());
        }
        let request = match config.kind {
            Kind::WebSearch => web_search::request(request, input),
            Kind::Pii if matches!(method, "detect" | "mask" | "unmask") => request.json(input),
            _ => request,
        };
        let raw = tokio::time::timeout(Duration::from_millis(config.timeout_ms), exchange(request))
            .await
            .map_err(|_| anyhow::anyhow!("Service deadline exceeded"))??;
        match config.kind {
            Kind::Pii => pii::normalize(method, input, raw),
            Kind::WebSearch => web_search::normalize(raw),
        }
    }
}

async fn exchange(request: reqwest::RequestBuilder) -> anyhow::Result<Value> {
    let mut response = request
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("Service request failed"))?;
    anyhow::ensure!(
        response.status() == reqwest::StatusCode::OK,
        "Service returned an error"
    );
    const MAX: u64 = 256_000;
    anyhow::ensure!(
        response.content_length().is_none_or(|n| n <= MAX),
        "Service response too large"
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow::anyhow!("Service response failed"))?
    {
        anyhow::ensure!(
            bytes.len() + chunk.len() <= MAX as usize,
            "Service response too large"
        );
        bytes.extend_from_slice(&chunk);
    }
    let raw: Value =
        serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("Invalid service response"))?;
    anyhow::ensure!(raw.is_object(), "Invalid service response");
    Ok(raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn configuration_rejects_insecure_remote_endpoints_and_embedded_secrets() {
        assert!(Config::new(Kind::Pii, "http://127.0.0.1:9000")
            .validate()
            .is_ok());
        assert!(Config::new(Kind::WebSearch, "https://search.example")
            .validate()
            .is_ok());
        for endpoint in [
            "http://search.example",
            "https://user:secret@search.example",
            "https://search.example/?token=secret",
            "file:///tmp/search",
        ] {
            assert!(Config::new(Kind::WebSearch, endpoint).validate().is_err());
        }
        assert!(Config::new(Kind::Pii, "https://pii.example")
            .credential_env("pii_key")
            .validate()
            .is_err());
        assert!(id("privacy-service").is_ok());
        assert!(id("../privacy").is_err());
    }
}
