//! Non-interactive client of an already running standalone instance.
use super::*;
use std::path::Path;

pub fn endpoint(raw: &str) -> Result<reqwest::Url> {
    let url = reqwest::Url::parse(raw)?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    ensure!(
        url.username().is_empty()
            && url.password().is_none()
            && (url.scheme() == "https" || (url.scheme() == "http" && local)),
        "Use an HTTPS endpoint or loopback HTTP without embedded credentials"
    );
    Ok(url)
}
pub async fn experiment(args: Vec<String>) -> Result<bool> {
    ensure!(
        args.len() == 2 || (args.len() == 3 && args[2] == "--allow-execution"),
        "Usage: openworker-observe experiment URL FILE [--allow-execution]"
    );
    let base = endpoint(&args[0])?;
    let token = setting("OW_OBSERVE_TOKEN").context("Set OW_OBSERVE_TOKEN")?;
    let path = Path::new(&args[1]);
    ensure!(path.metadata()?.len() < 65536, "Request file too large");
    let mut req: Value = serde_json::from_slice(&std::fs::read(path)?)?;
    ensure!(req.is_object(), "Expected experiment JSON object");
    req["execute"] = json!(args.len() == 3);
    ensure!(
        args.len() == 3 || req["versions"].as_array().is_some_and(Vec::is_empty),
        "Replay requires --allow-execution"
    );
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()?;
    let created: Value = client
        .post(base.join("/api/experiment")?)
        .bearer_auth(&token)
        .json(&req)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let key = db::required(&created, "id")?;
    ensure!(
        key.len() == 32 && key.bytes().all(|c| c.is_ascii_hexdigit()),
        "Invalid run ID"
    );
    eprintln!("Observe experiment {key}");
    let url = base.join(&format!("/api/run/{key}"))?;
    let start = std::time::Instant::now();
    loop {
        ensure!(
            start.elapsed() < Duration::from_secs(3600),
            "Experiment still running. Use the run ID to inspect it."
        );
        let report: Value = client
            .get(url.clone())
            .bearer_auth(&token)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        match db::required(&report, "state")? {
            "queued" | "running" => tokio::time::sleep(Duration::from_secs(1)).await,
            "completed" => {
                let s = &report["result"]["summary"];
                println!("{}", json!({"id":key,"summary":s}));
                return Ok(s["total"].as_u64().is_some_and(|v| v > 0)
                    && s["passed"] == s["total"]
                    && s["unknown"] == 0);
            }
            status => bail!("Experiment stopped: {status}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn credentials_stay_on_configured_secure_transports() {
        for url in [
            "file:///tmp/test",
            "http://example.org",
            "https://name:password@example.org",
        ] {
            assert!(endpoint(url).is_err())
        }
        for url in ["https://example.org/v1", "http://127.0.0.1:1234/"] {
            assert!(endpoint(url).is_ok())
        }
    }
}
