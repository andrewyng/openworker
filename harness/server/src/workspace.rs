use super::*;
use axum::http::header;

pub fn routes(s: Shared) -> Router {
    Router::new()
        .route("/api/workspace", get(list).post(change))
        .route("/api/projects",get(registry::list).post(registry::change))
        .route("/api/sources",post(sources::handle))
        .route("/api/variations",post(drafts::handle))
        .route("/api/project",post(projects::endpoint))
        .route("/api/evaluations",post(projects::create_evaluation))
        .layer(DefaultBodyLimit::max(4*1024*1024))
        .route("/api/workspace/test", post(test))

        .layer(middleware::from_fn_with_state(s.clone(), operator))
        .with_state(s)
        .route("/guide",get(|| async { axum::response::Html(include_str!("../docs/index.html")) }))
        .route("/favicon.ico",get(||async{
            ([(header::CONTENT_TYPE,"image/svg+xml")],r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#7795ff" transform="rotate(90 12 12)" d="M12 .1 13.7 9.15 22.3 6 15.4 12 22.3 18 13.7 14.85 12 23.9 10.3 14.85 1.7 18 8.6 12 1.7 6 10.3 9.15Z"/></svg>"##)
        }))
        .route(
            "/workspace.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css")],
                    concat!(include_str!("../ui/workspace.css"),"\n",include_str!("../ui/evaluations.css"),"\n",include_str!("../ui/projects.css")),
                )
            }),
        )
        .route(
            "/workspace.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript")],
                    concat!(
                        include_str!("../ui/shell.js"),
                        "\n",
                        include_str!("../ui/workspace.js"),
                        "\n",
                        include_str!("../ui/client.js"),"\n",include_str!("../ui/evaluations.js"),"\n",include_str!("../ui/projects.js")
                    ),
                )
            }),
        )
}
async fn operator(State(s): State<Shared>, req: Request<Body>, next: Next) -> Response {
    let h = req.headers();
    let get = |name: &str| {
        h.get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
    };
    if get("host") != s.observe.address()
        || (h.contains_key("origin") && get("origin") != format!("http://{}", s.observe.address()))
        || !s
            .observe
            .operator(get("authorization").strip_prefix("Bearer ").unwrap_or(""))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut r = next.run(req).await;
    r.headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    r
}
pub(super) fn reply(r: Result<Value>) -> Response {
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => {
            let msg = if e.downcast_ref::<rusqlite::Error>().is_some() {
                "Storage operation failed".into()
            } else {
                format!("{e:#}")
            };
            (StatusCode::BAD_REQUEST, Json(json!({"error":msg}))).into_response()
        }
    }
}
async fn list(State(s): State<Shared>) -> Response {
    let state = s.clone();
    reply(
        s.db(move |c| {
            let tx = c.unchecked_transaction()?;
            catalog::view(&tx, &state)
        })
        .await,
    )
}
async fn change(State(s): State<Shared>, Json(change): Json<catalog::Change>) -> Response {
    if let catalog::Change::Model { model } = &change {
        if let Err(e) = verify_model(&s.active.endpoint, model).await {
            return reply(Err(e));
        }
    }
    let state = s.clone();
    reply(s.write(move |tx| catalog::apply(tx, &state, change)).await)
}
#[derive(Deserialize)]
struct Sample {
    rules: Vec<String>,
    input: String,
}
async fn test(State(s): State<Shared>, Json(sample): Json<Sample>) -> Response {
    let mut d = s.active.clone();
    d.rules = sample.rules;
    let (clean, hits) = capabilities::redact(&d, &sample.input);
    let (clean, blocks) = capabilities::output(&d, clean);
    Json(json!({"text":clean,"hits":hits,"blocks":blocks})).into_response()
}

// Model IDs are only registered from the already trusted provider. Never follow redirects with its token.
async fn verify_model(endpoint: &str, model: &str) -> Result<()> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let mut request = client.get(format!("{}/models", endpoint.trim_end_matches('/')));
    if let Ok(key) = env::var("OW_MODEL_KEY") {
        request = request.bearer_auth(key);
    }
    let mut response = request
        .send()
        .await
        .context("Could not reach the configured model registry")?;
    ensure!(
        response.status().is_success(),
        "Provider did not return a list of models"
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= 2_000_000,
            "Model registry is too large"
        );
        bytes.extend_from_slice(&chunk);
    }
    let response: Value =
        serde_json::from_slice(&bytes).context("Unexpected model registry response")?;
    ensure!(
        response["data"]
            .as_array()
            .is_some_and(|list| list.iter().any(|v| v["id"] == model)),
        "Model ID is not listed by the configured provider"
    );
    Ok(())
}
