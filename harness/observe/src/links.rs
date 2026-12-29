// Relative API links stay independent of a server's current port. Only the
// CLI resolves them against its configured origin. Never link to bearer URLs.
use super::*;
use db::text;

pub(super) fn url(app: &str, pairs: &[(&str, &str)]) -> String {
    let mut q = reqwest::Url::parse("http://localhost/").unwrap();
    q.query_pairs_mut()
        .append_pair("app", app)
        .extend_pairs(pairs.iter().copied());
    format!("/?{}", q.query().unwrap())
}

pub(super) fn report(v: &mut Value) {
    let app = text(&v["app"]);
    let id = text(&v["id"]);
    let base = url(&app, &[("recorded", &id)]);
    let cfg = &v["config"];
    let sel = &cfg["selector"];
    let sides = sel["sides"].as_array();
    let count = sides.map_or(1, Vec::len);
    let mut links =
        json!({"report":base,"project":url(&app,&[]),"sessions":url(&app,&[("view","list")])});
    links["evaluation"] = json!(url(&app, &[("evaluation", &id)]));
    for f in ["passed", "failed", "unknown", "missing", "duplicate"] {
        links[f] = json!(format!("{base}&status={f}"));
    }
    if count > 1 {
        for f in ["regressed", "improved"] {
            links[f] = json!(format!("{base}&left=0&right={}&status={f}", count - 1));
        }
    }
    for (label, d) in [
        ("evaluator", &cfg["rubric"]),
        ("test_set", &sel["test_set"]),
    ] {
        if let Some(key) = d["id"].as_str() {
            links[label] = json!(url(&app, &[(label, key), ("rev", &d["rev"].to_string())]));
        }
    }
    if let Some(agent) = sel["agent"].as_str() {
        links["agent"] = json!(url(&app, &[("agent", agent)]));
        links["variations"] = json!(url(&app, &[("agent", agent), ("tab", "variations")]));
    }
    let variants=sides.into_iter().flatten().enumerate().map(|(i,s)|{
        let side=format!("{base}&side={i}");
        let mut l=json!({"report":side,"passed":format!("{side}&status=passed"),"failed":format!("{side}&status=failed"),
           "sessions":url(&app,&[("view","list"),("agent",&text(&sel["agent"])),("variation",&text(&s["variation"])),("batch",&text(&s["run"]))]),
           "variation":url(&app,&[("agent",&text(&sel["agent"])),("tab","variations"),("variation",&text(&s["variation"]))])});
        if i>0{
            let pair=format!("{base}&left=0&right={i}");
            l["comparison"]=json!(pair);
            l["improved"]=json!(format!("{pair}&status=improved"));
            l["regressed"]=json!(format!("{pair}&status=regressed"));
        }
        json!({"variation":s["variation"],"run":s["run"],"links":l})
    }).collect::<Vec<_>>();
    v["variations"] = json!(variants);
    v["links"] = links;
    v["link"] = json!(base);
    for (i, row) in v["result"]["rows"]
        .as_array_mut()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let case = format!("{base}&case={i}");

        let evidence = if count > 2 {
            format!("{case}&left=0&right={}", count - 1)
        } else {
            case.clone()
        };
        row["link"] = json!(evidence);
        row["links"] = json!({"evidence":evidence});
        for (side, g) in row["grades"]
            .as_array_mut()
            .into_iter()
            .flatten()
            .enumerate()
        {
            let sid = text(&g["session"]);
            let evidence = format!("{case}&side={side}");
            let mut l = json!({"evidence":evidence,"trace":url(&app,&[("session",&sid)]),
                "transcript":url(&app,&[("session",&sid),("tab","messages")])});
            if let Some(check) = g["checks"]
                .as_array()
                .and_then(|v| v.iter().position(|c| c["status"] == "fail"))
            {
                l["failedCheck"] = json!(format!("{evidence}&check={check}"));
            }
            if let Some(span) = g["toolSpan"].as_str() {
                l["tool"] = json!(url(&app, &[("session", &sid), ("span", span)]));
            }
            if let Some(turn) = g["firstTurn"].as_str() {
                l["turn"] = json!(url(&app, &[("session", &sid), ("turn", turn)]));
            }
            g["links"] = l;
        }
    }
}

pub(super) fn discover(v: &mut Value, app: &str) {
    v["links"] = json!({"project":url(app,&[]),"sessions":url(app,&[("view","list")]),"evaluations":url(app,&[("view","runs")]),"reports":url(app,&[("view","reports")])});
    if v["mode"] == "prod" {
        v["links"]["online"] = json!(url(app, &[("view", "online")]));
        v["links"]["review"] = json!(url(app, &[("view", "review")]));
    }
    for field in ["assets", "jobs", "recentSessions", "reviews", "policies"] {
        for item in v[field].as_array_mut().into_iter().flatten() {
            let id = text(&item["id"]);
            let key = match field {
                "jobs" => "recorded",
                "recentSessions" => "session",
                "reviews" => "review",
                "policies" => "policy",
                _ if item["kind"] == "test_set" => "test_set",
                _ => "evaluator",
            };
            let rev = item["rev"].to_string();
            let mut pairs = vec![(key, id.as_str())];
            if field == "assets" {
                pairs.push(("rev", rev.as_str()));
            }
            item["link"] = json!(url(app, &pairs))
        }
    }
}
