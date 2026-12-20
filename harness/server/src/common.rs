use anyhow::{bail, ensure, Context, Result};
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, Request, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env,
    path::PathBuf,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

mod api;
mod capabilities;
mod engine;
#[cfg(not(feature = "combined-preview"))]
mod interactions;
mod store;
fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
fn digest(data: &str) -> String {
    format!("{:x}", Sha256::digest(data.as_bytes()))
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Definition {
    #[serde(default = "seed_family")]
    family: String,
    #[serde(default = "seed_label")]
    variation: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    tools: Vec<String>,
    #[serde(default)]
    skills: Vec<String>,
    #[serde(default)]
    rules: Vec<String>,
    #[serde(default = "schema")]
    resources: u32,
    #[cfg(not(feature = "combined-preview"))]
    registration: callbacks::Registration,
    revision: u32,
    instructions: String,
    model: String,
    endpoint: String,
    #[serde(default)]
    require_approval: bool,
}
fn seed_family() -> String {
    "support-assistant".into()
}
fn seed_label() -> String {
    "Original".into()
}
fn schema() -> u32 {
    1
}
impl Definition {
    fn service(&self) -> String {
        catalog::service_name(&self.family)
    }
    fn name(&self) -> String {
        format!("{}@{}", self.family, self.revision)
    }
    fn validate(&self) -> Result<()> {
        let url = reqwest::Url::parse(&self.endpoint)?;
        ensure!(
            url.scheme() == "https"
                || (url.scheme() == "http"
                    && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))),
            "Use HTTPS or loopback HTTP"
        );
        ensure!(
            url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none(),
            "Use a model URL without credentials or query parameters"
        );
        ensure!(
            self.revision > 0
                && !self.model.trim().is_empty()
                && self.model.len() <= 128
                && !self.instructions.trim().is_empty()
                && self.instructions.len() <= 32000,
            "Invalid model, instructions or revision"
        );
        Ok(())
    }
}
