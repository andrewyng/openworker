//! Compare frozen grades. Report revisions never read current traces on export.
use super::*;
use db::text;
mod render;

pub(super) fn validate_details(goal: &Value, details: &Value, selector: &Value) -> Result<()> {
    ensure!(
        goal.is_null() || goal.as_str().is_some_and(|s| s.len() <= 4000),
        "Invalid goal"
    );
    if details.is_null() {
        return Ok(());
    }
    let sides = selector["sides"]
        .as_array()
        .context("Select a test set before describing variations")?;
    for (key, d) in details
        .as_object()
        .context("Expected variation details by label")?
    {
        ensure!(
            sides.iter().any(|s| s["variation"] == *key),
            "Unknown variation"
        );
        keys(
            d,
            &[
                "description",
                "instructions",
                "model",
                "tools",
                "temperature",
            ],
        )?;
        for k in ["description", "instructions", "model"] {
            ensure!(
                d[k].is_null() || d[k].as_str().is_some_and(|s| s.len() <= 16000),
                "Expected short text for {k}"
            );
        }
        ensure!(
            d["tools"].is_null()
                || d["tools"].as_array().is_some_and(|t| t.len() <= 128
                    && t.iter().all(|n| n.as_str().is_some_and(|s| s.len() <= 256))),
            "Expected tool names"
        );
        ensure!(
            d["temperature"].is_null() || d["temperature"].is_number(),
            "Expected numeric temperature"
        );
    }
    ensure!(
        details.to_string().len() <= 128000,
        "Configuration too large"
    );
    Ok(())
}

pub(super) fn compare(c: &mut Connection, v: &Value) -> Result<Value> {
    keys(v, &["app", "name", "runs", "goal"])?;
    let app = required(v, "app")?;
    let ids = v["runs"].as_array().context("Provide ordered run IDs")?;
    ensure!((2..=8).contains(&ids.len()), "Choose 2–8 runs");
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let key = format!("compare-{}", db::digest(&v.to_string()));
    if let Some(existing) = tx
        .query_row(
            "SELECT id FROM recorded_jobs WHERE app=? AND key=? AND json_type(selector,'$.sources')='array'",
            params![app, key],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        return job(&tx, app, &existing);
    }
    let mut sources = vec![];
    let mut sides = vec![];
    let mut rows = BTreeMap::new();
    let mut base = Value::Null;
    let mut observed = vec![];
    let mut excluded = vec![];
    let mut bytes = 0;
    for (i, id) in ids.iter().enumerate() {
        let j = job(&tx, app, id.as_str().context("Expected run ID")?)?;
        let cfg = &j["config"];
        let sel = &cfg["selector"];
        let side = &sel["sides"][0];
        ensure!(
            j["state"] == "completed" && sel["sides"].as_array().is_some_and(|s| s.len() == 1),
            "Choose completed single runs with a test set"
        );
        ensure!(!sides.contains(side), "Choose distinct recordings");
        if i == 0 {
            base = cfg.clone()
        } else {
            ensure!(
                ["project", "agent", "test_set"]
                    .iter()
                    .all(|k| base["selector"][*k] == sel[*k])
                    && cfg["rubric"] == base["rubric"]
                    && cfg["judge"] == base["judge"],
                "Use the same agent, test set revision, evaluator revision and judge"
            );
        }
        sides.push(side.clone());
        sources.push(json!({"id":id,"created":j["created"],"cutoff":j["cutoff"],"goal":cfg["goal"],"details":cfg["variationDetails"][text(&side["variation"])]}));
        observed.push(j["result"]["observed"][0].clone());
        for mut x in j["result"]["excluded"]
            .as_array()
            .into_iter()
            .flatten()
            .cloned()
        {
            x["side"] = json!(i);
            excluded.push(x)
        }
        let cases = j["result"]["rows"]
            .as_array()
            .context("Missing recorded grades")?;
        ensure!(i == 0 || cases.len() == rows.len(), "Different case sets");
        for r in cases {
            let k = required(r, "case")?.to_owned();
            if i == 0 {
                rows.insert(k.clone(), json!({"case":k,"grades":[]}));
            }
            let row = rows.get_mut(&k).context("Mismatched case IDs")?;
            if !r["gap"].is_null() {
                if row["gap"] != "duplicate" {
                    row["gap"] = r["gap"].clone()
                }
            } else {
                let mut g = r["grades"][0].clone();
                g.as_object_mut().context("Incomplete run")?.remove("links");
                bytes += g.to_string().len();
                ensure!(bytes <= 24000000, "Comparison too large");
                row["grades"].as_array_mut().unwrap().push(g);
            }
        }
    }
    for r in rows.values_mut() {
        if !r["gap"].is_null() {
            r.as_object_mut().unwrap().remove("grades");
        }
    }
    let result = summarize(
        json!({"paired":true,"rows":rows.into_values().collect::<Vec<_>>(),"observed":observed,"excluded":excluded}),
    )?;
    ensure!(
        result["summary"]["comparable"].as_u64().unwrap_or_default() > 0,
        "No shared graded cases"
    );
    let id = id();
    let name = v
        .get("name")
        .map(|_| required(v, "name"))
        .transpose()?
        .unwrap_or("Selected eval runs");
    base["name"] = json!(name);
    base["goal"] = v["goal"].clone();
    base["sources"] = json!(sources);
    base["selector"]["sides"] = json!(sides);
    base["maxJudgeCalls"] = json!(0);
    base.as_object_mut().unwrap().remove("variationDetails");
    base.as_object_mut().unwrap().remove("fromJob");
    validate_details(&v["goal"], &Value::Null, &base["selector"])?;
    tx.execute(
        "INSERT INTO recorded_jobs VALUES(?,?,?,?,?,'completed',?,?,?)",
        params![
            id,
            app,
            key,
            key,
            now(),
            0,
            base.to_string(),
            result.to_string()
        ],
    )?;
    tx.commit()?;
    job(c, app, &id)
}

fn link(app: &str, id: &str, rev: i64) -> String {
    links::url(app, &[("report", id), ("rev", &rev.to_string())])
}
fn load(c: &Connection, app: &str, v: &Value) -> Result<Value> {
    let id = required(v, "id")?;
    let rev = v["rev"].as_i64().context("Specify report revision")?;
    let body: String = c
        .query_row(
            "SELECT body FROM saved_reports WHERE app=? AND id=? AND rev=?",
            params![app, id, rev],
            |r| r.get(0),
        )
        .optional()?
        .context("Report revision unavailable")?;
    Ok(serde_json::from_str(&body)?)
}
fn template(j: &Value) -> Value {
    let cfg = &j["config"];
    let mut sections = vec![
        json!({"type":"text","heading":"Goal","content":text(&cfg["goal"])}),
        json!({"type":"text","heading":"Summary","content":""}),
        json!({"type":"variation_changes"}),
        json!({"type":"performance_summary"}),
        json!({"type":"test_results","filter":"all"}),
    ];
    if j["result"]["paired"] == true {
        sections.push(json!({"type":"changes"}))
    }
    sections.extend([
        json!({"type":"text","heading":"Findings and recommendations","content":""}),
        json!({"type":"evaluation_criteria"}),
    ]);
    json!({"app":j["app"],"comparison":j["id"],"title":cfg["name"],"author":"coding-agent","sections":sections})
}
pub(super) fn dispatch(c: &mut Connection, op: &str, v: &Value) -> Result<Value> {
    let app = required(v, "app")?;
    if op == "reports" {
        let mut list=array(c,"SELECT json_object('id',id,'rev',rev,'title',title,'author',author,'created',created,'comparison',source) FROM saved_reports WHERE app=? ORDER BY created DESC,rev DESC",[app])?;
        for r in &mut list {
            r["link"] = json!(link(app, &text(&r["id"]), r["rev"].as_i64().unwrap()));
        }
        return Ok(json!({"reports":list}));
    }
    if op == "report-template" {
        let mut def = if v.get("id").is_some() {
            load(c, app, v)?["definition"].clone()
        } else {
            template(&job(c, app, required(v, "comparison")?)?)
        };
        def.as_object_mut().unwrap().remove("revisionOf");
        return Ok(json!({"content":serde_yaml::to_string(&def)?,"definition":def}));
    }
    if op == "report" || op == "report-export" {
        let report = load(c, app, v)?;
        if op == "report-export" {
            return render::export(&report, required(v, "format")?);
        }
        let mut view = report;
        view["html"] = json!(render::fragment(&view));
        return Ok(view);
    }
    keys(
        v,
        &[
            "app",
            "comparison",
            "title",
            "author",
            "sections",
            "revisionOf",
        ],
    )?;
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let source = required(v, "comparison")?;
    let title = required(v, "title")?;
    let author = required(v, "author")?;
    let (rid, rev) = if let Some(prev) = v.get("revisionOf") {
        keys(prev, &["id", "rev"])?;
        let doc = load(&tx, app, prev)?;
        ensure!(
            doc["definition"]["comparison"] == source,
            "Revisions must retain their original comparison"
        );
        let rid = required(prev, "id")?;
        let latest: i64 = tx.query_row(
            "SELECT max(rev) FROM saved_reports WHERE app=? AND id=?",
            params![app, rid],
            |r| r.get(0),
        )?;
        ensure!(
            prev["rev"] == latest,
            "A newer revision exists. Open it before editing."
        );
        (rid.to_owned(), latest + 1)
    } else {
        (id(), 1)
    };
    let j = job(&tx, app, source)?;
    ensure!(
        j["state"] == "completed",
        "Choose a completed run or comparison"
    );
    let stamp = now();
    let mut doc = freeze(&tx, v, &j)?;
    doc["created"] = json!(stamp);
    doc["savedAt"] = json!(tx.query_row(
        "SELECT datetime(?1/1000, 'unixepoch')",
        [stamp],
        |row| row.get::<_, String>(0)
    )?);
    doc["definition"] = v.clone();
    if op == "report-preview" {
        doc["rev"] = json!(rev);
        let mut template = v.clone();
        template.as_object_mut().unwrap().remove("revisionOf");
        doc["template"] = json!(serde_yaml::to_string(&template)?);
        doc["html"] = json!(render::fragment(&doc));
        return Ok(doc);
    }
    doc["id"] = json!(rid);
    doc["rev"] = json!(rev);
    doc["link"] = json!(link(app, &rid, rev));
    let body = doc.to_string();
    ensure!(
        body.len() <= 16000000,
        "Report exceeds 16 MB. Reduce the included evidence."
    );
    tx.execute(
        "INSERT INTO saved_reports VALUES(?,?,?,?,?,?,?,?)",
        params![app, rid, rev, stamp, title, author, source, body],
    )?;
    tx.commit()?;
    Ok(doc)
}
fn title(c: &Connection, app: &str, kind: &str, a: &Value) -> Result<String> {
    if a.is_null() {
        return Ok("Selected sessions".to_string());
    }
    let name: String = c.query_row(
        "SELECT name FROM docs WHERE app=? AND kind=? AND id=? AND rev=?",
        params![app, kind, a["id"].as_str(), a["rev"].as_i64()],
        |r| r.get(0),
    )?;
    Ok(format!("{} · revision {}", name, a["rev"]))
}
fn cell(v: &Value) -> String {
    v.as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("Unavailable")
        .to_owned()
}
fn mean(rows: &[&Value], i: usize, k: &str) -> String {
    let xs = rows
        .iter()
        .filter_map(|r| r["grades"][i][k].as_f64())
        .collect::<Vec<_>>();
    if xs.is_empty() {
        return "Unavailable".into();
    }
    let n = xs.iter().sum::<f64>() / xs.len() as f64;
    let mut s = match k {
        "costUsd" => format!("USD {n:.5}"),
        "ms" => format!("{:.2} s", n / 1000.),
        _ => format!("{n:.0}"),
    };
    if xs.len() != rows.len() {
        s += &format!(" ({}/{})", xs.len(), rows.len())
    }
    s
}
fn freeze(c: &Connection, v: &Value, j: &Value) -> Result<Value> {
    let app = required(v, "app")?;
    let cfg = &j["config"];
    let sel = &cfg["selector"];
    let result = &j["result"];
    let summary = &result["summary"];
    let rows = result["rows"].as_array().context("Missing grades")?;
    let comparable: Vec<_> = rows
        .iter()
        .filter(|r| r["grades"].is_array() && r["outcome"] != "unknown")
        .collect();
    let fallback = vec![json!({"variation":"Selected sessions","run":j["id"]})];
    let sides = sel["sides"].as_array().unwrap_or(&fallback);
    let sections = v["sections"]
        .as_array()
        .context("Provide ordered sections")?;
    ensure!(
        (1..=30).contains(&sections.len()) && v.to_string().len() <= 256000,
        "Use 1–30 sections and at most 256 KB"
    );
    let opts = |k: &str| sections.iter().any(|s| s["type"] == k);
    let mut raw = vec![];
    let mut labels = vec![];
    let mut metrics = vec![];
    let mut variants = vec![];
    let mut configs = vec![];
    let mut receipts = vec![];
    let mut budget = 0;
    for (i, side) in sides.iter().enumerate() {
        let src = &cfg["sources"][i];
        let label = format!("{} · {}", cell(&side["variation"]), cell(&side["run"]));
        let d = if src.is_object() {
            &src["details"]
        } else {
            &cfg["variationDetails"][text(&side["variation"])]
        };
        let cutoff = src["cutoff"]
            .as_i64()
            .or_else(|| j["cutoff"].as_i64())
            .context("Missing cutoff")?;
        receipts.push(json!({"run":side["run"],"variation":side["variation"],"source":src.get("id").unwrap_or(&j["id"]),"cutoff":cutoff}));
        let mut models = BTreeSet::new();
        for row in rows {
            let g = &row["grades"][i];
            if let Some(sid) = g["session"].as_str() {
                let mut q=c.prepare_cached("SELECT DISTINCT json_extract(data,'$.model') FROM spans WHERE app=? AND sid=? AND seq<=? AND json_type(data,'$.model')='text'")?;
                for m in q.query_map(params![app, sid, cutoff], |r| r.get::<_, String>(0))? {
                    models.insert(m?);
                }
                if opts("transcripts") || opts("tool_calls") {
                    let capture = capture(&steps(c, app, sid, cutoff)?, sid);
                    budget += capture.to_string().len();
                    ensure!(budget <= 8000000, "Reduce the raw evidence in this report");
                    raw.push((row["case"].clone(), label.clone(), capture));
                }
            }
        }
        let model = if models.is_empty() {
            cell(&d["model"])
        } else {
            models.into_iter().collect::<Vec<_>>().join(", ")
        };
        variants.push(json!([label, model, cell(&d["description"])]));
        configs.push(json!([
            label,
            model,
            cell(&d["instructions"]),
            d["tools"]
                .as_array()
                .map(|t| t.iter().map(text).collect::<Vec<_>>().join(", "))
                .unwrap_or("Unavailable".into()),
            d["temperature"]
                .as_f64()
                .map(|x| x.to_string())
                .unwrap_or("Unavailable".into())
        ]));
        let wins = comparable
            .iter()
            .filter(|r| r["grades"][i]["status"] == "pass")
            .count();
        let n = comparable.len();
        let pct = if n == 0 {
            "Unavailable".to_string()
        } else {
            format!("{:.1}%", 100. * wins as f64 / n as f64)
        };
        metrics.push(json!([
            label,
            format!("{wins}/{n}"),
            n - wins,
            pct,
            mean(&comparable, i, "ms"),
            mean(&comparable, i, "tokens"),
            mean(&comparable, i, "costUsd")
        ]));
        labels.push(label);
    }
    let mut parts = vec![];
    let mut seen = BTreeSet::new();
    for s in sections {
        let k = required(s, "type")?;
        ensure!(k == "text" || seen.insert(k), "Repeated evidence section");
        if k == "text" {
            keys(s, &["type", "heading", "content"])?;
            required(s, "heading")?;
            let md = s["content"]
                .as_str()
                .filter(|x| x.len() <= 32000)
                .context("Invalid Markdown text")?;
            render::validate(md)?;
            if !md.trim().is_empty() {
                parts.push(s.clone())
            }
            continue;
        }
        if k != "test_results" {
            keys(s, &["type"])?
        }
        let (heading, cols, data) = match k {
            "variation_changes" => (
                "Variation details",
                json!(["Variation · run", "Model", "Description"]),
                variants.clone(),
            ),
            "configuration_snapshots" => (
                "Configuration at collection",
                json!([
                    "Variation · run",
                    "Model",
                    "Instructions supplied by the app",
                    "Tool names",
                    "Temperature"
                ]),
                configs.clone(),
            ),
            "performance_summary" => (
                "Performance",
                json!([
                    "Variation · run",
                    "Passed",
                    "Failed",
                    "Pass rate",
                    "Mean time",
                    "Mean tokens",
                    "Mean cost"
                ]),
                metrics.clone(),
            ),
            "test_cases" => {
                let set = reference(c, app, "test_set", &sel["test_set"])?;
                let mut table = vec![];
                for (key, case) in cases(&set)? {
                    for (i, input) in inputs(case)?.iter().enumerate() {
                        table.push(json!([
                            key,
                            i + 1,
                            input,
                            if i == 0 {
                                text(&case["expected"])
                            } else {
                                String::new()
                            }
                        ]));
                    }
                }
                (
                    "Test inputs and expectations",
                    json!(["Case", "Turn", "User message", "Expected behavior"]),
                    table,
                )
            }
            "test_results" => {
                keys(s, &["type", "filter"])?;
                let f = s
                    .get("filter")
                    .map(|x| x.as_str().unwrap_or(""))
                    .unwrap_or("all");
                ensure!(
                    matches!(f, "all" | "failed" | "passed" | "unknown"),
                    "Use all, passed, failed or unknown"
                );
                let mut table = vec![];
                for r in rows {
                    let has_fail = r["grades"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|g| g["status"] == "fail");
                    if !(f == "all"
                        || f == "failed" && has_fail
                        || f == "passed" && r["outcome"] == "passed"
                        || f == "unknown" && (r["outcome"] == "unknown" || !r["gap"].is_null()))
                    {
                        continue;
                    }
                    let mut cells = vec![r["case"].clone()];
                    for i in 0..sides.len() {
                        let g = &r["grades"][i];
                        let mut status = text(g.get("status").unwrap_or(&r["gap"]));
                        for check in g["checks"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter(|x| x["status"] == "fail")
                        {
                            status += &format!(" · {}", text(&check["name"]))
                        }
                        cells.push(json!(status));
                    }
                    table.push(json!(cells));
                }
                let mut cols = vec!["Case".to_string()];
                cols.extend(labels.clone());
                (
                    match f {
                        "failed" => "Cases with failures",
                        "passed" => "Cases passed by all",
                        "unknown" => "Ungraded cases",
                        _ => "Test results",
                    },
                    json!(cols),
                    table,
                )
            }
            "changes" => {
                ensure!(sides.len() >= 2, "Changes require a comparison");
                let mut table = vec![];
                for i in 1..labels.len() {
                    for row in &comparable {
                        let a = &row["grades"][0]["status"];
                        let b = &row["grades"][i]["status"];
                        if a != b {
                            table.push(json!([
                                row["case"],
                                labels[0],
                                labels[i],
                                if b == "pass" { "Improved" } else { "Regressed" }
                            ]))
                        }
                    }
                }
                (
                    "Improvements and regressions",
                    json!(["Case", "Reference", "Compared with", "Change"]),
                    table,
                )
            }
            "evaluation_criteria" => {
                let rule = reference(c, app, "rubric", &cfg["rubric"])?;
                let table = rule["checks"]
                    .as_array()
                    .context("Missing criteria")?
                    .iter()
                    .map(|x| {
                        json!([
                            x["name"],
                            x["type"],
                            x["text"],
                            x["when"].as_str().unwrap_or("Always")
                        ])
                    })
                    .collect();
                (
                    "Evaluation criteria",
                    json!(["Check", "Type", "Rule", "Condition"]),
                    table,
                )
            }
            "transcripts" | "tool_calls" => {
                let chat = k == "transcripts";
                let mut table = vec![];
                for (case, label, e) in &raw {
                    for x in e[if chat { "messages" } else { "tools" }]
                        .as_array()
                        .into_iter()
                        .flatten()
                    {
                        table.push(json!([
                            case,
                            label,
                            if chat {
                                "Conversation"
                            } else {
                                x["tool"].as_str().unwrap_or("Tool")
                            },
                            x["input"],
                            x["output"]
                        ]));
                    }
                }
                (
                    if chat { "Transcripts" } else { "Tool calls" },
                    json!(["Case", "Variation · run", "Source", "Input", "Output"]),
                    table,
                )
            }
            _ => bail!("Unknown section type {k}"),
        };
        parts.push(json!({"type":k,"heading":heading,"columns":cols,"rows":data}));
    }
    ensure!(!seen.is_empty(), "Include an evidence section");
    let context = json!({"application":app,"agent":sel["agent"],"testSetName":title(c,app,"test_set",&sel["test_set"])?,"evaluator":title(c,app,"rubric",&cfg["rubric"])?,"judge":cfg["judge"],"graded":j["created"],"comparable":summary["comparable"],"total":summary["total"],"missing":summary["missing"],"duplicate":summary["duplicate"],"unknown":summary["unknown"],"excluded":result["excluded"].as_array().map_or(0,Vec::len)});
    Ok(
        json!({"schema":"openworker.report/v1","context":context,"sources":receipts,"sections":parts}),
    )
}
