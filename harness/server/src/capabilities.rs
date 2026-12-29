//! Reviewed capabilities only. No shell, network or host filesystem delegation.
#[cfg(not(feature = "combined-preview"))]
pub use super::callbacks::{install, validate};
use super::*;
#[cfg(feature = "combined-preview")]
use openworker_sdk::{agents::Harness, Tool};
use regex::Regex;

#[cfg(feature = "combined-preview")]
pub const TOOLS: [(&str, &str); 3] = [
    ("list_charges", "Look up the two settled payments for the local example order."),
    ("get_refund_policy", "Read the support workspace's duplicate payment policy."),
    ("open_case", "Create a local billing review case for a verified duplicate. Returns the case ID. Never issues a refund."),
];
pub const SKILLS: [(&str, &str); 3] = [
    ("Payment investigation", "For duplicate payments, check settled entries and look up the refund policy before replying."),
    ("Escalation checklist", "For a confirmed duplicate over $100, open a case if the tool is available and include its actual ID. Never invent an ID."),
    ("Tone guide", "Acknowledge the concern and explain the next step in plain language."),
];
pub const RULES: [&str; 4] = [
    "Redact card numbers",
    "Redact SSNs",
    "Remove API secrets",
    "Block refund promises",
];
#[cfg(feature = "combined-preview")]
pub fn validate(d: &Definition) -> Result<()> {
    ensure!(d.resources == schema(), "Unsupported resource revision");
    for (selected, allowed) in [
        (&d.tools, TOOLS.map(|v| v.0).to_vec()),
        (&d.skills, SKILLS.map(|v| v.0).to_vec()),
        (&d.rules, RULES.to_vec()),
    ] {
        for (i, k) in selected.iter().enumerate() {
            ensure!(
                allowed.contains(&k.as_str()) && !selected[..i].contains(k),
                "Unavailable or duplicated capability: {k}"
            );
        }
    }
    Ok(())
}
pub fn redact(d: &Definition, input: &str) -> (String, Vec<Value>) {
    let mut text = input.to_string();
    let mut hits = vec![];
    for (i, pattern, mask) in [
        (0, r"\b(?:[0-9][ -]?){12,18}[0-9]\b", "[CARD]"),
        (1, r"\b[0-9]{3}-[0-9]{2}-[0-9]{4}\b", "[SSN]"),
        (
            2,
            r"(?i)\b(?:sk-|api[_-]?key\s*[:=]\s*|bearer\s+)[a-z0-9._-]+",
            "[SECRET]",
        ),
    ] {
        if !d.rules.iter().any(|r| r == RULES[i]) {
            continue;
        }
        let re = Regex::new(pattern).expect("static preset");
        if re.is_match(&text) {
            text = re.replace_all(&text, mask).into_owned();
            hits.push(json!({"rule":RULES[i],"action":"redacted","phase":"input"}));
        }
    }
    (text, hits)
}
pub fn output(d: &Definition, text: String) -> (String, Vec<Value>) {
    if d.rules.iter().any(|r| r == RULES[3]) && Regex::new(r"(?i)\b(?:(?:guarantee|promise|issue[d]?|process(?:ed)?|will receive|will get|approved)\b.{0,36}\brefund|refund (?:is |has been |will be )?(?:guaranteed|approved|issued|processed)|will refund)\b").unwrap().is_match(&text) {
        return ("A billing review is required before a refund can be confirmed.".into(), vec![json!({"rule":RULES[3],"phase":"output","action":"blocked"})]);
    }
    (text, vec![])
}
pub fn record(c: &Connection, rid: &str, list: &[Value]) -> Result<()> {
    for value in list {
        c.execute(
            "INSERT INTO effects(run,body) VALUES(?,?)",
            params![rid, value.to_string()],
        )?;
    }
    Ok(())
}
pub fn effects(c: &Connection, rid: &str) -> Result<Vec<Value>> {
    let mut q = c.prepare("SELECT body FROM effects WHERE run=? ORDER BY seq")?;
    let rows = q.query_map([rid], |r| r.get::<_, String>(0))?;
    rows.map(|r| Ok(serde_json::from_str(&r?)?)).collect()
}
#[cfg(feature = "combined-preview")]
pub async fn install(
    h: &Harness,
    server: &Shared,
    d: &Definition,
    sid: &str,
    rid: &str,
) -> Result<()> {
    validate(d)?;
    let mut tools = vec![];
    for (name, description) in TOOLS {
        if !d.tools.iter().any(|v| v == name) {
            continue;
        }
        let server = server.clone();
        let sid = sid.to_string();
        let rid = rid.to_string();
        let tool = Tool::new(name).description(description).handler(move |args, _| {
            let s = server.clone();
            let sid = sid.clone();
            let rid = rid.clone();
            async move {
                ensure!(args.as_object().is_some_and(|x| x.is_empty()), "No arguments expected");
                let start = now();
                s.write(move |tx| {
                    let value = match name {
                        "list_charges" => json!({"order":"EX-41","settled":[{"id":"P-231","usd":149},{"id":"P-232","usd":149}],"confirmed_duplicate":true}),
                        "get_refund_policy" => json!({"policy":"Duplicates over $100 need human billing review. Never guarantee a refund."}),
                        "open_case" => {
                            let checked = effects(tx, &rid)?.iter().any(|v| v["tool"] == "list_charges");
                            if checked {
                                let code = format!("B-{}", &digest(&sid)[..6].to_uppercase());
                                tx.execute("INSERT OR IGNORE INTO cases VALUES(?,?,?)", params![code, sid, now()])?;
                                let stored: String = tx.query_row("SELECT id FROM cases WHERE session=?", [sid], |r| r.get(0))?;
                                json!({"case_id":stored,"state":"pending","destination":"local test ledger"})
                            } else {
                                json!({"error":"Verify the charge with list_charges before opening a case"})
                            }
                        }
                        _ => bail!("Unknown tool"),
                    };
                    let item = json!({"tool":name,"input":args,"output":value,"start":start,"end":now(),"outcome":if value.get("error").is_none(){"ok"}else{"error"}});
                    record(tx, &rid, &[item])?;
                    Ok(value)
                })
                .await
            }
        });
        tools.push(tool);
    }
    if !tools.is_empty() {
        h.register_tools("support", tools).await?;
    }
    Ok(())
}

#[cfg(all(test, feature = "combined-preview"))]
mod tests {
    use super::*;
    fn fixture() -> Definition {
        serde_json::from_value(json!({"model":"test","instructions":"Answer briefly","endpoint":"http://127.0.0.1:9000/v1","revision":1,"rules":RULES})).unwrap()
    }
    #[test]
    fn input_guardrails_replace_before_submission() {
        let (text, hits) = redact(
            &fixture(),
            "4111 1111 1111 1111, 123-45-6789, api_key=example007",
        );
        assert_eq!(text, "[CARD], [SSN], [SECRET]");
        assert_eq!(hits.len(), 3);
        assert!(redact(&fixture(), &text).1.is_empty());
    }
    #[test]
    fn refund_output_filter_is_opt_in() {
        let mut d = fixture();
        let answer = "I guarantee a full refund.";
        assert_eq!(output(&d, answer.into()).1[0]["action"], "blocked");
        d.rules.clear();
        assert_eq!(output(&d, answer.into()).0, answer);
    }
    #[test]
    fn missing_or_duplicate_assets_cannot_run() {
        let mut d = fixture();
        assert!(validate(&d).is_ok());
        d.tools = vec!["missing".into()];
        assert!(validate(&d).is_err());
        d.tools = vec!["open_case".into(), "open_case".into()];
        assert!(validate(&d).is_err());
        d.tools.clear();
        d.resources += 1;
        assert!(validate(&d).is_err());
    }
}
