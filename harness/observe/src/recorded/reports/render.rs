use super::*;
use pulldown_cmark::{html, Event, Options, Parser, Tag};

// Restrict authored Markdown to local, non-executable formatting, even when
// the document will be opened outside Observe.
pub(super) fn validate(md: &str) -> Result<()> {
    for event in Parser::new(md) {
        ensure!(!matches!(event,Event::Html(_)|Event::InlineHtml(_)|Event::Start(Tag::Image{..}|Tag::Link{..}|Tag::Heading{..})),
    "Use plain Markdown paragraphs, lists, emphasis and code. Set the heading separately. No HTML, links or embeds.");
    }
    Ok(())
}
fn escape(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        match c {
            '\n' | '\r' | '\t' => out.push(' '),
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ if matches!(c, '|' | '*' | '_' | '[' | ']' | '`' | '\\' | '~' | '#') => {
                out.push('\\');
                out.push(c)
            }
            _ if !c.is_control() => out.push(c),
            _ => {}
        }
    }
    out
}
fn value(x: &Value) -> String {
    if x.is_null() {
        "—".into()
    } else if let Some(t) = x.as_str() {
        escape(t)
    } else {
        escape(&x.to_string())
    }
}
fn line(data: &Value) -> String {
    format!(
        "| {} |\n",
        data.as_array()
            .unwrap()
            .iter()
            .map(value)
            .collect::<Vec<_>>()
            .join(" | ")
    )
}
fn markdown(doc: &Value) -> String {
    let d = &doc["definition"];
    let c = &doc["context"];
    let mut out=format!("# {}\n\n**Author** {} · **Revision** {} · **Application** {} · **Agent** {}\n\n**Test set** {}  \n**Evaluator** {}\n\n",
        value(&d["title"]),value(&d["author"]),value(&doc["rev"]),value(&c["application"]),value(&c["agent"]),value(&c["testSetName"]),value(&c["evaluator"]));
    if !c["judge"].is_null() {
        out += &format!("**Judge** {}\n\n", value(&c["judge"]));
    }
    out += &format!(
        "**Coverage** {} of {} cases graded",
        c["comparable"], c["total"]
    );
    for k in ["missing", "duplicate", "unknown", "excluded"] {
        if c[k].as_u64().unwrap_or(0) > 0 {
            out += &format!(" · {} {}", c[k], k);
        }
    }
    out += "\n\n";
    for s in doc["sections"].as_array().unwrap() {
        out += &format!("## {}\n\n", value(&s["heading"]));
        if s["type"] == "text" {
            out += &format!(
                "*Written by {}*\n\n{}\n\n",
                value(&d["author"]),
                text(&s["content"])
            );
        } else {
            out += "*Recorded by Observe*\n\n";
            let rows = s["rows"].as_array().unwrap();
            if rows.is_empty() {
                out += "No matching cases.\n\n";
                continue;
            }
            out += &line(&s["columns"]);
            out += &format!(
                "|{}\n",
                " --- |".repeat(s["columns"].as_array().unwrap().len())
            );
            for row in rows {
                out += &line(row)
            }
            out.push('\n');
        }
    }
    out += &format!(
        "---\n\nSource {} · saved {} UTC\n",
        value(&d["comparison"]),
        value(&doc["savedAt"])
    );
    out
}
pub(super) fn fragment(doc: &Value) -> String {
    let mut html = String::new();
    let md = markdown(doc);
    let parser = Parser::new_ext(&md, Options::ENABLE_TABLES).filter(|e| {
        !matches!(
            e,
            Event::Html(_)
                | Event::InlineHtml(_)
                | Event::Start(Tag::Link { .. } | Tag::Image { .. })
        )
    });
    html::push_html(&mut html, parser);
    html
}
pub(super) fn export(doc: &Value, format: &str) -> Result<Value> {
    let content = match format {
        "json" => serde_json::to_string_pretty(doc)?,
        "markdown" => markdown(doc),
        "html" => format!(
            r#"<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>OpenWorker Observe report</title><style>{}</style><main><header>OpenWorker Observe &nbsp; / &nbsp; Saved report</header>{}</main></html>"#,
            include_str!("report.css"),
            fragment(doc)
        ),
        _ => bail!("Choose markdown, html or json"),
    };
    Ok(json!({"content":content}))
}
