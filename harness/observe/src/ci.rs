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
    ensure!(
        req.get("schedule").is_none(),
        "Use Evaluations to schedule a run"
    );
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

/// Same recorded-only API from either existing launcher. No execution flags.
pub async fn quality(args: Vec<String>) -> Result<()> {
    match quality_request(&args).await {
        Ok(v)
            if matches!(
                args.first().map(String::as_str),
                Some("report-export" | "report-template" | "test-export")
            ) =>
        {
            print!("{}", v["content"].as_str().context("Missing document")?)
        }
        Ok(v) => println!("{v}"),
        Err(e) => {
            eprintln!("{}", json!({"error": e.to_string()}));
            std::process::exit(2)
        }
    }
    Ok(())
}
async fn quality_request(args: &[String]) -> Result<Value> {
    use std::io::Read;
    let op = args.first().map(String::as_str).unwrap_or("help");
    if op == "help" || op == "--help" {
        return Ok(
            json!({"usage":"quality OP [request.json|-]","operations":["test-config","test-index","test-runs","test-evidence","test-save","test-report","test-export","discover","plan","apply","export","coverage","submit","result","wait","compare","report-template","report-preview","report-save","reports","report","report-export"],"env":["OW_SERVER_URL","OW_OBSERVE_TOKEN"],"api":"/api/v1/quality/"}),
        );
    }
    ensure!(
        args.len() <= 2
            && matches!(
                op,
                "discover"
                    | "test-config"
                    | "test-index"
                    | "test-runs"
                    | "test-evidence"
                    | "test-save"
                    | "test-report"
                    | "test-export"
                    | "plan"
                    | "apply"
                    | "export"
                    | "coverage"
                    | "submit"
                    | "result"
                    | "compare"
                    | "report-template"
                    | "report-preview"
                    | "report-save"
                    | "reports"
                    | "report"
                    | "report-export"
                    | "wait"
            ),
        "See quality help"
    );
    let mut bytes = Vec::new();
    match args.get(1).map(String::as_str) {
        Some("-") => std::io::stdin().take(4194305).read_to_end(&mut bytes)?,
        Some(file) => std::fs::File::open(file)?
            .take(4194305)
            .read_to_end(&mut bytes)?,
        None => {
            bytes.extend_from_slice(b"{}");
            bytes.len()
        }
    };
    ensure!(bytes.len() <= 4194304, "Request too large");
    let mut body: Value = if op.starts_with("report") {
        serde_yaml::from_slice(&bytes).context("Expected a YAML or JSON report request")?
    } else {
        serde_json::from_slice(&bytes)?
    };
    let url = endpoint(&setting("OW_SERVER_URL").context("Set OW_SERVER_URL")?)?;
    ensure!(
        url.fragment().is_none() && url.query().is_none() && url.path() == "/",
        "Use the server origin only"
    );
    let token = setting("OW_OBSERVE_TOKEN").context("Set OW_OBSERVE_TOKEN")?;
    let wait = op == "wait";
    let target = url.join(&format!(
        "/api/v1/quality/{}",
        if wait { "result" } else { op }
    ))?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(60))
        .build()?;
    let start = std::time::Instant::now();
    if wait {
        body = json!({"app":db::required(&body,"app")?,"id":db::required(&body,"id")?});
    }
    loop {
        let response = client
            .post(target.clone())
            .bearer_auth(&token)
            .json(&body)
            .send()
            .await?;
        let status = response.status();
        let mut report: Value = response
            .json()
            .await
            .context("No JSON response. Check operator credentials and endpoint")?;
        ensure!(
            status.is_success(),
            "{}",
            report["error"].as_str().unwrap_or("Quality request failed")
        );
        // Only resolve known response fields. Never treat recorded text as a URL.
        fn resolve(node: &mut Value, url: &reqwest::Url) -> Result<()> {
            fn absolute(link: &mut Value, url: &reqwest::Url) -> Result<()> {
                if let Some(path) = link.as_str().filter(|s| s.starts_with("/?")) {
                    *link = json!(url.join(path)?.as_str());
                }
                Ok(())
            }
            if let Some(v) = node.get_mut("link") {
                absolute(v, url)?
            }
            if let Some(values) = node.get_mut("links").and_then(Value::as_object_mut) {
                for v in values.values_mut() {
                    absolute(v, url)?
                }
            }
            for key in [
                "reports",
                "assets",
                "jobs",
                "recentSessions",
                "reviews",
                "policies",
                "variations",
                "grades",
                "rows",
            ] {
                if let Some(items) = node.get_mut(key).and_then(Value::as_array_mut) {
                    for item in items {
                        resolve(item, url)?
                    }
                }
            }
            Ok(())
        }
        resolve(&mut report, &url)?;
        if let Some(result) = report.get_mut("result") {
            resolve(result, &url)?
        }
        if !wait || report["state"] != "running" {
            return Ok(report);
        }
        ensure!(
            start.elapsed() < Duration::from_secs(900),
            "Still running. Poll by ID."
        );
        tokio::time::sleep(Duration::from_millis(400)).await;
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
