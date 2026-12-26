//! The computer-use helper program. See `openworker_computer_tools::helper`.
use openworker_computer_tools::helper;

fn main() -> std::io::Result<()> {
    let mut arguments = std::env::args().skip(1);
    match arguments.next().as_deref() {
        None => helper::serve(std::io::stdin().lock(), std::io::stdout()),
        Some("--version") => {
            println!(
                "openworker-computer-helper {} protocol {}",
                env!("CARGO_PKG_VERSION"),
                helper::PROTOCOL
            );
            Ok(())
        }
        Some(_) => {
            eprintln!("usage: openworker-computer-helper [--version]");
            eprintln!("Started by an app. Reads one JSON request per line and answers on standard output.");
            std::process::exit(2);
        }
    }
}
