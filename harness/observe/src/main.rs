#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> anyhow::Result<()> {
    openworker_observe::serve(std::env::args().skip(1).collect(), |_| {
        Ok(axum::Router::new())
    })
    .await
}
