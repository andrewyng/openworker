// The combined service stays buildable for prior local preview users and draft export.
// Distribution checks reject that feature, including a matching-version combined binary.
#[cfg(feature = "combined-preview")]
include!("combined.rs");

#[cfg(not(feature = "combined-preview"))]
mod standalone;

#[cfg(not(feature = "combined-preview"))]
#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> anyhow::Result<()> {
    standalone::run(std::env::args().skip(1).collect()).await
}
