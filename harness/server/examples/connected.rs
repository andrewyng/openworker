//! Synthetic support check against a running loopback preview.
use openworker_sdk::{agents::Harness, service::ConnectOptions};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let service = Harness::connect(ConnectOptions::new(
        std::env::var("OW_SERVER_URL")?,
        "default",
        "OW_APP_TOKEN",
    ))
    .await?;
    let agent = service.agent("support-assistant").await?;
    let session = agent.new_session_with(Default::default(), None).await?;
    let session = service.resume(session.reference()).await?;
    let task = session
        .send(
            "A customer asks about a duplicate payment. Ask one brief clarifying question.",
            None,
        )
        .await?;
    let result = task.result().await?;
    anyhow::ensure!(
        result.status == "completed" && result.final_output.is_some(),
        "Rust client run failed: {:?}",
        result.failure
    );
    println!(
        "Rust SDK completed one turn after resuming. Cursor {}",
        result.cursor
    );
    service.disconnect();
    Ok(())
}
