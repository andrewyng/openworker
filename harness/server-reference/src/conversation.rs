//! Service callers select a name. Only deployment settings supply a destination,
//! field list and credential references. Check the principal again at dispatch.
use crate::Config;
use anyhow::{ensure, Context, Result};
use openworker_runtime::{
    conversation::{Binding, Choice, ConversationSinkConfig, Options},
    integrations::{Configured, Mode},
};
use openworker_store_postgres::service_catalog::Admission;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Destination {
    pub principals: BTreeSet<String>,
    pub mode: Mode,
    pub config: ConversationSinkConfig,
}
pub type Destinations = BTreeMap<String, Destination>;

pub fn options(config: &Config, input: &Admission, principal: &str) -> Result<Options> {
    let mut data = Options {
        memory: input.memory.clone(),
        memory_scope: input.memory_scope.clone(),
        conversation_sinks: None,
    };
    data.validate()?;
    if let Some(Choice::Provider(p)) = &data.memory {
        ensure!(
            p.provider_options == serde_json::json!({})
                && config.integrations.contains_key(&p.provider),
            "Select an installed memory provider without options"
        );
    }
    if let Some(scope) = data.memory_scope.as_mut() {
        *scope = openworker_runtime::bundle::digest(&serde_json::to_vec(&(principal, &scope))?);
    }
    Ok(data)
}

pub fn select(
    destinations: &Destinations,
    requested: Option<&[String]>,
    principal: &str,
) -> Result<Vec<ConversationSinkConfig>> {
    let mut pending = BTreeSet::new();
    for id in requested.unwrap_or_default() {
        ensure!(pending.insert(id.as_str()), "Duplicate conversation sink");
    }
    let mut selected = vec![];
    for (id, d) in destinations {
        if !d.principals.contains(principal) || d.mode == Mode::Forbidden {
            continue;
        }
        let explicit = pending.remove(id.as_str());
        if explicit
            || d.mode == Mode::Required
            || (requested.is_none() && d.mode == Mode::OnByDefault)
        {
            selected.push(d.config.clone().with_id(id));
        }
    }
    ensure!(pending.is_empty(), "Conversation destination unavailable");
    Options {
        conversation_sinks: Some(selected.clone()),
        ..Default::default()
    }
    .validate()?;
    Ok(selected)
}
pub fn resolve(
    config: &Config,
    configured: &Configured,
    input: &Admission,
    principal: &str,
) -> Result<Vec<Binding>> {
    select(
        &config.conversation_sinks,
        input.conversation_sinks.as_deref(),
        principal,
    )?
    .into_iter()
    .map(|c| configured.bind_sink(c))
    .collect()
}

pub fn permitted(destinations: &Destinations, binding: &Binding, principal: &str) -> Result<()> {
    let id = binding.config.id();
    let d = destinations
        .get(id)
        .context("Conversation destination removed")?;
    ensure!(
        d.mode != Mode::Forbidden
            && d.principals.contains(principal)
            && d.config.clone().with_id(id) == binding.config,
        "Conversation grant changed"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn destination_is_bound_to_principal_and_configuration() {
        let mut destinations = Destinations::new();
        let def = Destination {
            principals: BTreeSet::from(["app1".into()]),
            mode: Mode::Required,
            config: ConversationSinkConfig::new("adapter").include(["userText"]),
        };
        destinations.insert("review".into(), def);
        let cfg = select(&destinations, Some(&[]), "app1")
            .unwrap()
            .pop()
            .unwrap();
        assert!(select(&destinations, Some(&["review".into()]), "app2").is_err());
        let b = Binding::new(cfg, "1").unwrap();
        permitted(&destinations, &b, "app1").unwrap();
        assert!(permitted(&destinations, &b, "app2").is_err());
        destinations
            .get_mut("review")
            .unwrap()
            .config
            .include
            .clear();
        assert!(permitted(&destinations, &b, "app1").is_err());
        destinations.get_mut("review").unwrap().mode = Mode::Forbidden;
        assert!(select(&destinations, Some(&["review".into()]), "app1").is_err());
    }
}
