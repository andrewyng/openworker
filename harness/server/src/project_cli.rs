use super::*;
use projects::Input;
pub async fn main() -> Result<()> {
    let args = env::args().skip(2).collect::<Vec<_>>();
    match run(&args).await {
        Ok(v) => {
            println!("{}", serde_json::to_string(&v)?);
            Ok(())
        }
        Err(e) => {
            eprintln!(
                "{}",
                json!({"error":{"code":"project_error","command":args.first(),"message":format!("{e:#}")}})
            );
            std::process::exit(1)
        }
    }
}
async fn run(args: &[String]) -> Result<Value> {
    let op = args.first().map(String::as_str).unwrap_or("help");
    let v = |i| -> Result<&str> {
        args.get(i)
            .map(String::as_str)
            .context("Missing argument. See openworker-server project help")
    };
    let mut url;
    let mut payload = None;
    let path = match op {
        "help" | "--help" => {
            return Ok(
                json!({"usage":["validate DIR","plan DIR","apply DIR PLAN","list APP","run APP ID REV --execute","result RUN_ID","keygen DIRECTORY","pack DIR BINDINGS PRIVATE_KEY OUTPUT","verify BUNDLE BINDINGS PUBLIC_KEY","activate BUNDLE BINDINGS PUBLIC_KEY ROOT","rollback BINDINGS PUBLIC_KEY ROOT"],"operator":["OW_SERVER_URL","OW_OBSERVE_TOKEN"]}),
            )
        }
        "keygen" | "pack" | "activate" | "verify" | "rollback" => return release::command(args),
        "plan" | "validate" | "apply" => {
            ensure!(
                args.len() == if op == "apply" { 3 } else { 2 },
                "Check command arguments. Use project help"
            );
            let input = Input::read(std::path::Path::new(v(1)?))?;
            let project = input.validate("configured-model")?;
            if op == "validate" {
                return Ok(
                    json!({"valid":true,"project":project.id,"targets":project.definitions.len(),"evaluations":input.files.keys().filter(|k|k.starts_with("quality/evaluations/")).count()}),
                );
            }
            payload = Some(json!({"input":input,"plan":args.get(2)}));
            "project".into()
        }
        "list" => {
            ensure!(args.len() == 2, "Expected list APP");
            "library".into()
        }
        "result" => {
            ensure!(
                args.len() == 2
                    && v(1)?.len() == 32
                    && v(1)?.bytes().all(|b| b.is_ascii_hexdigit()),
                "Invalid run ID"
            );
            format!("run/{}", v(1)?)
        }
        "run" => {
            ensure!(
                args.len() == 5 && v(4)? == "--execute",
                "Pass --execute to authorize model and judge calls"
            );
            payload = Some(
                json!({"app":v(1)?,"evaluation":{"id":v(2)?,"rev":v(3)?.parse::<u32>()?},"execute":true}),
            );
            "experiment".into()
        }
        _ => bail!("Unknown project command. See project help"),
    };
    url = reqwest::Url::parse(&env::var("OW_SERVER_URL").context("Set OW_SERVER_URL")?)?;
    ensure!(
        url.scheme() == "http"
            && url.host_str() == Some("127.0.0.1")
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && url.path() == "/",
        "Use the loopback server URL without credentials"
    );
    url.set_path(&format!("/api/{path}"));
    if op == "list" {
        url.query_pairs_mut()
            .append_pair("app", v(1)?)
            .append_pair("run_kind", "evaluation")
            .append_pair("compact", "true");
    }
    let token = env::var("OW_OBSERVE_TOKEN").context("Set OW_OBSERVE_TOKEN")?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let req = if let Some(body) = payload {
        client.post(url).json(&body)
    } else {
        client.get(url)
    };
    let res = req.bearer_auth(token).send().await?;
    let status = res.status();
    let data: Value = res
        .json()
        .await
        .with_context(|| format!("Server returned {status}"))?;
    ensure!(
        status.is_success(),
        "Server returned {}: {}",
        status,
        data["error"]
    );
    if op == "list" {
        let rows=data["evaluations"].as_array().context("Expected evaluation list")?.iter().map(|e|json!({"id":e["id"],"rev":e["rev"],"name":e["name"],"purpose":e["purpose"],"owner":e["owner"],"target":e["minimumPassRate"],"pin":e["pin"],"path":e["path"]})).collect::<Vec<_>>();
        return Ok(
            json!({"evaluations":rows,"history":data["history"],"schedules":data["schedules"]}),
        );
    }
    Ok(data)
}
