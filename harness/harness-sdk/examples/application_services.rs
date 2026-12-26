//! Opt-in qualification of configured services with public and synthetic inputs.
use anyhow::{ensure, Result};
use openworker_sdk::{
    services::{pii, web_search, PiiContext},
    Harness, Sandbox,
};

#[tokio::main]
async fn main() -> Result<()> {
    let pii_url = std::env::var("PII_SENTINEL_URL").ok();
    let search_url = std::env::var("SEARXNG_URL").ok();
    ensure!(
        pii_url.is_some() || search_url.is_some(),
        "Set PII_SENTINEL_URL or SEARXNG_URL"
    );
    let tmp = tempfile::tempdir()?;
    let owned = Harness::create(
        Harness::builder()
            .state_dir(tmp.path().to_owned())
            .sandbox(Sandbox::Off),
    )
    .await?;
    let connected = Harness::connect(owned.client().clone()).await?;
    if let Some(url) = pii_url {
        owned
            .services()
            .configure("privacy", pii::configure(url))
            .await?;
        let client = connected.services().get::<pii::Client>("privacy").await?;
        client.live().await?;
        client.ready().await?;
        let _ = client.capabilities().await?;
        let text = "Contact alice@example.com";
        let ctx = PiiContext {
            sandbox_id: "demo".into(),
            session_id: openworker_runtime::id("test"),
        };
        ensure!(
            !client.detect(text, "en").await?.spans.is_empty(),
            "Expected an email detection"
        );
        let masked = client.mask(text, "en", ctx.clone()).await?;
        ensure!(
            masked.changed && !masked.text.contains("alice@example.com"),
            "Expected a masked email"
        );
        let other = PiiContext {
            session_id: openworker_runtime::id("other"),
            ..ctx.clone()
        };
        ensure!(
            client.unmask(&masked.text, other).await?.text != text,
            "Unexpected cross-context restoration"
        );
        ensure!(
            client.unmask(&masked.text, ctx).await?.text == text,
            "Expected same-context restoration"
        );
        println!("PII health, detection, masking and scoped restoration passed");
    }
    if let Some(url) = search_url {
        owned
            .services()
            .configure("research", web_search::configure(url))
            .await?;
        let client = connected
            .services()
            .get::<web_search::Client>("research")
            .await?;
        let page = client.search("Rust programming language").await?;
        ensure!(
            !page.results.is_empty(),
            "No search results from this provider"
        );
        println!("{} returned {} results", page.provider, page.results.len());
        for result in page.results.iter().take(3) {
            println!("{} {}", result.source, result.url);
        }
    }
    owned.shutdown().await?;
    Ok(())
}
