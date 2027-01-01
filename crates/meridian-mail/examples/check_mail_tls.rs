//! Explicit opt-in connectivity check for the built-in presets. No credentials,
//! mailbox operations or test submissions. Never runs as part of the application.
use std::collections::BTreeSet;

#[tokio::main]
async fn main() {
    let mut failed = 0;
    let mut seen = BTreeSet::new();
    for p in meridian_mail::PROVIDERS {
        for (host, port) in [(p.imap, 993), (p.smtp, 465)] {
            if host.is_empty() || !seen.insert((host, port)) {
                continue;
            }
            match meridian_mail::check_greeting(p.id, port == 993).await {
                Ok(()) => println!("{host}:{port} OK"),
                Err(e) => {
                    eprintln!("{host}:{port} {e}");
                    failed += 1;
                }
            }
        }
    }
    println!("{} endpoints, {failed} failed", seen.len());
    if failed > 0 {
        std::process::exit(1);
    }
}
