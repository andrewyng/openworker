fn main() {
    #[allow(unused_mut)]
    let mut registry = openworker_sdk::ToolRegistry::default();
    // Only the engine an application starts beside itself can see that
    // application's desktop. Sandbox and checkout modes never get the tool.
    #[cfg(feature = "computer-use")]
    if std::env::args().nth(1).as_deref() == Some("harness-stdio") {
        openworker_sdk::computer_use::register(&mut registry)
            .expect("Computer-use tool registration");
    }
    openworker_sdk::cli::main_with_registry(registry);
}
