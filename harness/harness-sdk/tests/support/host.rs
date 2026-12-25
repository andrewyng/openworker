// Development-only conformance host. Never ship this fixture to partners.
mod integrations;
mod tool;
fn main() {
    // Explicit test database setup for cross-language conformance clients.
    // This binary is gated by test-support and is never a partner deliverable.
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("sdk-test-migrate") {
        let config: openworker_sdk::HostConfig =
            serde_json::from_slice(&std::fs::read(&args[2]).unwrap()).unwrap();
        config.storage.migrate().unwrap();
        return;
    }
    if std::env::args().any(|s| s == "sdk-malformed") {
        println!("not a protocol frame");
        return;
    }
    #[allow(unused_mut)]
    let mut tools = tool::registry();
    // The same rule as the standard engine: only an engine started beside its
    // application can see that application's desktop.
    #[cfg(feature = "computer-use")]
    if args.get(1).map(String::as_str) == Some("harness-stdio") {
        openworker_sdk::computer_use::register(&mut tools).expect("Computer-use tool registration");
    }
    openworker_sdk::cli::main_with_integrations(tools, integrations::registry().unwrap());
}
