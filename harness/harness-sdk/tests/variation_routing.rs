use openworker_sdk::{agents::Agent, select_variation};
#[test]
fn shared_sdk_vector() {
    let split = [(50, 'A'), (50, 'B')];
    let names: String = (0..10000)
        .map(|i| *select_variation(&format!("admission-{i}"), &split).unwrap())
        .collect();
    assert_eq!(&names[..16], "BBABBBAAAABBBBBA");
    assert_eq!(names.matches('A').count(), 4992);
    assert!(select_variation("test", &[(20, 0), (10, 1)]).is_err());
    assert!(select_variation("", &split).is_err());
    let base = Agent::new("original").instructions("Check the policy");
    let copy = base.variation("alternative").instructions("Also escalate");
    assert_eq!(copy.id(), "alternative");
    assert_eq!(base.id(), "original");
}

/// Run against a disposable server with an installed model.
#[tokio::test]
#[ignore = "requires OW_SERVER_URL and credentials for a fresh standalone test installation"]
async fn standalone_variations() -> anyhow::Result<()> {
    use openworker_sdk::service::{ConnectOptions, Service};
    use serde_json::json;
    let url = std::env::var("OW_SERVER_URL")?;
    let operator =
        Service::connect(ConnectOptions::new(&url, "default", "OW_OBSERVE_TOKEN")).await?;
    let app = Service::connect(ConnectOptions::new(&url, "default", "OW_APP_TOKEN")).await?;
    let mut choices = vec![];
    for label in ["Original", "Friendly"] {
        let config = json!({"family":"rust-routing","title":"Rust routing","variation":label,"prompt":format!("{label} greeting"),"model":std::env::var("OW_MODEL")?});
        let handle = operator.save_variation(config, label).await?;
        choices.push((50, handle.id));
    }
    let catalog = app.variations("rust-routing").await?;
    assert_eq!(catalog["variations"].as_array().unwrap().len(), 2);
    for key in ["admission-0", "admission-2"] {
        let pin = select_variation(key, &choices)?;
        let agent = app.agent(pin).await?;
        let session = agent.new_session("local", Some(key)).await?;
        let reference = session.reference();
        assert_eq!(&reference.agent, pin);
        assert_eq!(app.resume(reference).await?.reference().agent, *pin);
    }
    Ok(())
}

/// Uses only synthetic messages, with no application tools installed.
#[tokio::test]
#[ignore = "requires a Chat Completions model and OW_MODEL_URL"]
async fn embedded_variations() -> anyhow::Result<()> {
    use openworker_sdk::{
        agents::{Harness, RunStatus, Sandbox},
        Credentials, ModelProvider,
    };
    let tmp = tempfile::tempdir()?;
    let mut provider =
        ModelProvider::chat_completions("Local").base_url(std::env::var("OW_MODEL_URL")?);
    if std::env::var_os("OW_MODEL_KEY").is_some() {
        provider = provider.credentials(Credentials::from_env("OW_MODEL_KEY").memory_only());
    }
    let host = Harness::builder()
        .state_dir(tmp.path().to_owned())
        .model_provider(provider)
        .sandbox(Sandbox::Off)
        .embedded()
        .await?;
    let original = Agent::new("original")
        .model("Local", std::env::var("OW_MODEL")?)
        .instructions("Answer only with the word red.");
    let alternate = original
        .variation("alternate")
        .instructions("Answer only with the word blue.");
    let table = [
        (50, host.create_agent(original).await?),
        (50, host.create_agent(alternate).await?),
    ];
    for (key, expected) in [("admission-0", "blue"), ("admission-2", "red")] {
        let agent = select_variation(key, &table)?;
        let session = agent.new_session().await?;
        let result = session.send("What color?").await?.result().await?;
        assert_eq!(result.status, RunStatus::Completed);
        assert!(result
            .final_output
            .unwrap()
            .to_lowercase()
            .contains(expected));
    }
    host.shutdown().await?;
    Ok(())
}
