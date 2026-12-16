//! A dataset file: the list of cases an app runs its agent on.
//!
//! The file is text with one case per line, each line a JSON object (JSONL):
//!
//! ```json
//! {"id": "messy-downloads", "input": "Organize this directory.", "workspace": {"dir": "fixtures/messy"}, "checks": [{"type": "finished"}, {"type": "no_files_lost"}]}
//! ```
//!
//! [`parse`] reads the text and checks every case, with the rules that scoring itself uses for
//! the checks. It either returns every case or every problem, each with its line number, so
//! a wrong case is found before a model is called. The rules are here and nowhere else:
//! every SDK and every front door reads the same file the same way.
//!
//! Nothing here touches a folder. `workspace.dir` is a relative path that the caller
//! resolves against the folder of the dataset file.
//!
//! Problems quote text from the file (case IDs, check names). Control characters are removed
//! and length is capped, but the words are the file's: never treat a problem as an
//! instruction.
use crate::{
    file_scorers::{self, FileCheck},
    run_record::canonical,
    scorers::{self, claim, clean, need, Check, Custom, Invalid, Item},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub const SCHEMA_VERSION: u8 = 1;
/// The largest dataset text that is read.
pub const MAX_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_CASES: usize = 10_000;
/// Problems reported for one file. A file with more is cut off here, with a note.
pub const MAX_PROBLEMS: usize = 100;
const MAX_ID: usize = 80;
const MAX_TAGS: usize = 32;
const MAX_TAG: usize = 64;
const MAX_FILES: usize = 1000;
const MAX_PATH: usize = 1024;
const MAX_DEPTH: usize = 32;
const MAX_PART: usize = 255;

/// One text file of a case's starting folder, written inside the dataset file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct File {
    /// Relative to the folder, with `/` between the parts.
    pub path: String,
    pub text: String,
}

/// The folder a case starts from: a folder next to the dataset file (`dir`), or text files
/// written inside the dataset file (`files`). Exactly one of the two.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Workspace {
    /// Relative to the folder of the dataset file, and inside it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<File>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Case {
    pub id: String,
    /// The text sent to the agent. For a case with `messages`, the first of them.
    pub input: String,
    /// The user's messages of a conversation, in order: each is sent once the agent has
    /// answered the one before, in the same session. The trial is scored as one
    /// conversation. Empty for a case of one message.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub messages: Vec<String>,
    /// A reference answer. `matches_expected` and `expected_overlap` compare the reply with
    /// it; a judge given `reference: true` reads it; a check written as code gets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<Workspace>,
    /// The case's ready-made checks, in the form a scoring call takes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<Item>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// The app's own data for the case. It is passed through as written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
    /// The turn the case was saved from, when it was. The runner does not read it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<Source>,
}

/// The turn a case was saved from.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub session_id: String,
    pub turn_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Dataset {
    pub schema_version: u8,
    /// Fingerprint of the cases. It is the same for two files that hold the same cases in
    /// the same order, however their lines are spaced or their fields are ordered.
    pub digest: String,
    pub cases: Vec<Case>,
}

/// One thing wrong in a dataset file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Problem {
    /// The line, counted from 1. 0 when the problem is about the file as a whole.
    pub line: usize,
    /// The case's `id`, when the line got far enough to have one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub message: String,
}
impl std::fmt::Display for Problem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match (self.line, &self.id) {
            (0, None) => write!(f, "{}", self.message),
            (0, Some(id)) => write!(f, "case {id}: {}", self.message),
            (line, Some(id)) => write!(f, "line {line} (case {id}): {}", self.message),
            (line, None) => write!(f, "line {line}: {}", self.message),
        }
    }
}

/// The problems of one file as text for a person: a count, then one problem per line.
pub fn report(problems: &[Problem]) -> String {
    let mut text = match problems.len() {
        1 => "The dataset has 1 problem:".to_owned(),
        n => format!("The dataset has {n} problems:"),
    };
    for problem in problems {
        text.push_str("\n  ");
        text.push_str(&problem.to_string());
    }
    text
}

/// A case as it is written in the file. `checks` are still plain data here.
struct Written {
    id: String,
    input: String,
    messages: Vec<String>,
    expected: Option<String>,
    workspace: Option<Workspace>,
    checks: Vec<Value>,
    tags: Vec<String>,
    metadata: Option<Map<String, Value>>,
    source: Option<Source>,
}
/// At most this many messages in a case.
pub const MAX_MESSAGES: usize = 50;
const FIELDS: [&str; 9] = [
    "id",
    "input",
    "messages",
    "expected",
    "workspace",
    "checks",
    "tags",
    "metadata",
    "source",
];
/// Reads the fields of one case. Every message names the field it is about.
fn written(mut fields: Map<String, Value>) -> Result<Written, Invalid> {
    if let Some(unknown) = fields.keys().find(|key| !FIELDS.contains(&key.as_str())) {
        return Err(Invalid(format!(
            "`{}` is not a field of a case. The fields are: {}",
            clean(unknown, 80),
            FIELDS.join(", ")
        )));
    }
    fn text(fields: &mut Map<String, Value>, name: &str) -> Result<Option<String>, Invalid> {
        match fields.remove(name) {
            None => Ok(None),
            Some(Value::String(text)) => Ok(Some(text)),
            Some(_) => Err(Invalid(format!("`{name}` must be a text"))),
        }
    }
    let id = text(&mut fields, "id")?
        .ok_or_else(|| Invalid("a case needs an `id`: its own name in this file".into()))?;
    let input = text(&mut fields, "input")?;
    let messages = match fields.remove("messages") {
        None => vec![],
        Some(Value::Array(list)) => list
            .into_iter()
            .map(|m| match m {
                Value::String(m) => Ok(m),
                _ => Err(Invalid("`messages` must be a list of texts".into())),
            })
            .collect::<Result<Vec<_>, _>>()?,
        Some(_) => return Err(Invalid("`messages` must be a list of texts".into())),
    };
    let input = match (input, messages.first()) {
        (Some(_), Some(_)) => {
            return Err(Invalid(
                "a case has `input` (one message) or `messages` (a conversation), and not both"
                    .into(),
            ))
        }
        (Some(input), None) => input,
        (None, Some(first)) => first.clone(),
        (None, None) => {
            return Err(Invalid(
                "a case needs an `input`: the text sent to the agent (or `messages`, for a conversation)".into(),
            ))
        }
    };
    let expected = text(&mut fields, "expected")?;
    let workspace = match fields.remove("workspace") {
        None => None,
        Some(value @ Value::Object(_)) => Some(
            serde_json::from_value(value)
                .map_err(|error| Invalid(format!("workspace: {error}")))?,
        ),
        Some(_) => {
            return Err(Invalid(
                "`workspace` must be an object with `dir` or `files`".into(),
            ))
        }
    };
    let checks = match fields.remove("checks") {
        None => vec![],
        Some(Value::Array(checks)) => checks,
        Some(_) => return Err(Invalid("`checks` must be a list of checks".into())),
    };
    let tags = match fields.remove("tags") {
        None => vec![],
        Some(Value::Array(tags)) => tags
            .into_iter()
            .map(|tag| match tag {
                Value::String(tag) => Ok(tag),
                _ => Err(Invalid("`tags` must be a list of texts".into())),
            })
            .collect::<Result<_, _>>()?,
        Some(_) => return Err(Invalid("`tags` must be a list of texts".into())),
    };
    let metadata = match fields.remove("metadata") {
        None => None,
        Some(Value::Object(metadata)) => Some(metadata),
        Some(_) => return Err(Invalid("`metadata` must be an object".into())),
    };
    let source = match fields.remove("source") {
        None => None,
        Some(value) => {
            let source: Source = serde_json::from_value(value).map_err(|_| {
                Invalid("`source` must be an object with `session_id` and `turn_id`".into())
            })?;
            let fits =
                |id: &str| (1..=128).contains(&id.len()) && !id.chars().any(char::is_control);
            if !fits(&source.session_id) || !fits(&source.turn_id) {
                return Err(Invalid(
                    "`source` IDs must be 1 to 128 characters without control characters".into(),
                ));
            }
            Some(source)
        }
    };
    Ok(Written {
        id,
        input,
        messages,
        expected,
        workspace,
        checks,
        tags,
        metadata,
        source,
    })
}

/// One ready-made check as a dataset file writes it: the check's own data, such as
/// `{"type": "tool_not_called", "tool": "files.delete_directory"}`, and beside it two
/// optional fields: `name` (your own name for the result) and `optional` (reported, but not
/// counted). Returns it in the form a scoring call takes, checked.
pub fn check_item(written: Value) -> Result<Item, Invalid> {
    check_item_with(written, &[])
}

/// Like [`check_item`], for an app that has checks of its own: `custom` holds the names it
/// registered them under (see [`custom_names`]). A check with such a `type` is kept as a
/// name and its settings, for the app's code to run.
pub fn check_item_with(written: Value, custom: &[String]) -> Result<Item, Invalid> {
    let Value::Object(mut fields) = written else {
        return Err(Invalid(
            "a check is an object with a `type`, such as {\"type\": \"finished\"}".into(),
        ));
    };
    let name = match fields.remove("name") {
        None => None,
        Some(Value::String(name)) => Some(name),
        Some(_) => return Err(Invalid("a check's `name` must be a text".into())),
    };
    let optional = match fields.remove("optional") {
        None => false,
        Some(Value::Bool(optional)) => optional,
        Some(_) => return Err(Invalid("a check's `optional` must be true or false".into())),
    };
    let kind = match fields.get("type") {
        Some(Value::String(kind)) => kind.clone(),
        _ => {
            return Err(Invalid(
                "a check needs a `type`, such as {\"type\": \"finished\"}".into(),
            ))
        }
    };
    let wrong = |error: serde_json::Error| Invalid(format!("{}: {error}", clean(&kind, 80)));
    let mut item = Item {
        name,
        optional,
        ..Item::default()
    };
    if custom.contains(&kind) {
        fields.remove("type");
        item.custom = Some(Custom {
            kind,
            settings: fields,
        });
        return Ok(item);
    }
    if kind == "judge" {
        fields.remove("type");
        let judge: crate::judge::Judge =
            serde_json::from_value(Value::Object(fields)).map_err(wrong)?;
        crate::judge::validate(&judge)?;
        item.judge = Some(judge);
        return Ok(item);
    }
    need(
        file_scorers::is_file_check(&kind) || scorers::is_check(&kind),
        || {
            let own = if custom.is_empty() {
                String::new()
            } else {
                format!(". This app's own checks are: {}", custom.join(", "))
            };
            format!(
                "`{}` is not a check. The checks are: {}, {}, judge{own}",
                clean(&kind, 80),
                scorers::TYPES.join(", "),
                file_scorers::TYPES.join(", ")
            )
        },
    )?;
    let data = Value::Object(fields);
    if file_scorers::is_file_check(&kind) {
        let check: FileCheck = serde_json::from_value(data).map_err(wrong)?;
        // A wrong setting is refused even when there are no listings to check it on.
        file_scorers::file_check(None, &check)?;
        item.file_check = Some(check);
    } else {
        let check: Check = serde_json::from_value(data).map_err(wrong)?;
        scorers::validate(&check)?;
        item.check = Some(check);
    }
    Ok(item)
}

/// The name an entry's result will carry.
fn result_name(item: &Item) -> String {
    if let Some(name) = &item.name {
        return name.clone();
    }
    if let Some(custom) = &item.custom {
        return custom.kind.clone();
    }
    if item.judge.is_some() {
        return "judge".into();
    }
    match (&item.check, &item.file_check) {
        (Some(check), _) => scorers::criterion(check),
        (_, Some(check)) => file_scorers::file_check(None, check)
            .map(|given| given.criterion)
            .unwrap_or_default(),
        _ => String::new(),
    }
}

/// Names Windows keeps for devices. A file or folder cannot have one, with or without an
/// extension, so a dataset that uses one would not run on every machine.
const DEVICES: [&str; 22] = [
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

/// A relative path that names the same place on every machine, with `/` between its parts.
/// Either slash is accepted in the file.
fn portable(path: &str, what: &str) -> Result<String, Invalid> {
    need(!path.is_empty() && path.len() <= MAX_PATH, || {
        format!("{what} must be 1 to {MAX_PATH} bytes long")
    })?;
    let path = path.replace('\\', "/");
    need(!path.starts_with('/'), || {
        format!("{what} must be a relative path, and this one starts at the root")
    })?;
    let parts: Vec<&str> = path.split('/').collect();
    need(parts.len() <= MAX_DEPTH, || {
        format!("{what} may be at most {MAX_DEPTH} folders deep")
    })?;
    for part in &parts {
        let shown = || clean(part, 80);
        need(!part.is_empty() && *part != "." && *part != "..", || {
            format!(
                "{what} must not have an empty part, `.` or `..`: it has to stay inside its folder"
            )
        })?;
        need(part.len() <= MAX_PART, || {
            format!("{what} has a part longer than {MAX_PART} bytes")
        })?;
        need(
            !part
                .chars()
                .any(|c| c.is_control() || r#":*?"<>|"#.contains(c)),
            || {
                format!(
                    "{what} has the part `{}`, which holds a character that file names cannot have on every system (one of : * ? \" < > | or a control character)",
                    shown()
                )
            },
        )?;
        need(!part.ends_with(' ') && !part.ends_with('.'), || {
            format!(
                "{what} has the part `{}`, which ends in a space or a dot; Windows cannot keep such a name",
                shown()
            )
        })?;
        let stem = part.split('.').next().unwrap_or_default().to_lowercase();
        need(!DEVICES.contains(&stem.as_str()), || {
            format!(
                "{what} has the part `{}`, which is a device name on Windows and cannot be a file or folder there",
                shown()
            )
        })?;
    }
    Ok(parts.join("/"))
}

fn workspace(written: Workspace) -> Result<Workspace, Invalid> {
    match (written.dir, written.files) {
        (Some(dir), None) => Ok(Workspace {
            dir: Some(portable(&dir, "workspace.dir")?),
            files: None,
        }),
        (None, Some(files)) => {
            need(files.len() <= MAX_FILES, || {
                format!(
                    "workspace.files takes at most {MAX_FILES} files, and this case has {}; use workspace.dir for a larger folder",
                    files.len()
                )
            })?;
            // File names differ by case on some systems and not on others, so two paths
            // that differ only by case are refused: the folder would not be the same everywhere.
            let mut taken: BTreeMap<String, bool> = BTreeMap::new();
            let mut out = Vec::with_capacity(files.len());
            for file in files {
                let path = portable(&file.path, "a workspace file's path")?;
                let folded = path.to_lowercase();
                let twice = || {
                    format!(
                        "workspace.files names `{}` twice (file names are compared without regard to case)",
                        clean(&path, 200)
                    )
                };
                need(taken.get(&folded) != Some(&true), twice)?;
                let mut end = 0;
                while let Some(at) = folded[end..].find('/') {
                    end += at;
                    let folder = &folded[..end];
                    need(taken.get(folder) != Some(&true), || {
                        format!(
                            "workspace.files has `{}` both as a file and as a folder",
                            clean(folder, 200)
                        )
                    })?;
                    taken.insert(folder.to_owned(), false);
                    end += 1;
                }
                need(taken.get(&folded) != Some(&false), || {
                    format!(
                        "workspace.files has `{}` both as a file and as a folder",
                        clean(&path, 200)
                    )
                })?;
                taken.insert(folded, true);
                out.push(File {
                    path,
                    text: file.text,
                });
            }
            Ok(Workspace {
                dir: None,
                files: Some(out),
            })
        }
        _ => Err(Invalid(
            "workspace takes `dir` (a folder next to the dataset file) or `files` (text files written here), and exactly one of them".into(),
        )),
    }
}

/// Gives a check that compares with a reference answer the case's own: `expected`, or the
/// facts in `metadata.facts`. A reference written in the check itself is kept. A judge with
/// `reference: true` needs the case's `expected`.
fn fill_reference(
    item: &mut Item,
    expected: Option<&str>,
    metadata: Option<&Map<String, Value>>,
) -> Result<(), Invalid> {
    if let Some(judge) = item.judge.as_mut() {
        if judge.reference && judge.expected.is_none() {
            let Some(expected) = expected else {
                return Err(Invalid(
                    "a judge with `reference: true` reads the case's `expected`, and this case has none"
                        .into(),
                ));
            };
            // The case's answer is the judge's reference, checked as one given in the check.
            judge.expected = Some(expected.to_owned());
            crate::judge::validate(judge).map_err(|e| Invalid(e.to_string()))?;
        }
        return Ok(());
    }
    let Some(check) = item.check.as_mut() else {
        return Ok(());
    };
    let Some(wanted) = scorers::wants_reference(check) else {
        return Ok(());
    };
    let kind = scorers::kind_of(check);
    match check {
        Check::MatchesExpected { expected: slot, .. }
        | Check::ExpectedOverlap { expected: slot, .. } => {
            let Some(expected) = expected else {
                return Err(Invalid(format!(
                    "`{kind}` compares the reply with the case's `{wanted}`, and this case has none"
                )));
            };
            *slot = Some(expected.to_owned());
        }
        Check::ExpectedFacts { facts, .. } => {
            let given = metadata.and_then(|m| m.get("facts"));
            let Some(list) = given.and_then(Value::as_array) else {
                return Err(Invalid(format!(
                    "`{kind}` needs its `facts`, or the case's `metadata.facts`: a list of short texts"
                )));
            };
            *facts = list
                .iter()
                .map(|f| f.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()
                .ok_or_else(|| Invalid("`metadata.facts` is a list of texts".into()))?;
        }
        _ => {}
    }
    scorers::validate(check)
}

fn case(written: Written, custom: &[String]) -> Result<Case, Invalid> {
    if written.messages.is_empty() {
        need(!written.input.trim().is_empty(), || {
            "`input` must not be empty: it is the text sent to the agent".into()
        })?;
    } else {
        need((2..=MAX_MESSAGES).contains(&written.messages.len()), || {
            format!(
                "`messages` holds 2 to {MAX_MESSAGES} messages; a case of one message uses `input`"
            )
        })?;
        for (n, message) in written.messages.iter().enumerate() {
            need(!message.trim().is_empty(), || {
                format!("message {} must not be empty", n + 1)
            })?;
        }
    }
    let workspace = written.workspace.map(workspace).transpose()?;
    need(written.checks.len() <= scorers::MAX_ITEMS, || {
        format!(
            "a case takes at most {} checks, and this one has {}",
            scorers::MAX_ITEMS,
            written.checks.len()
        )
    })?;
    let mut checks = Vec::with_capacity(written.checks.len());
    let mut names = Vec::with_capacity(written.checks.len());
    for (n, check) in written.checks.into_iter().enumerate() {
        let at = |Invalid(message): Invalid| Invalid(format!("check {}: {message}", n + 1));
        let mut item = check_item_with(check, custom).map_err(at)?;
        fill_reference(
            &mut item,
            written.expected.as_deref(),
            written.metadata.as_ref(),
        )
        .map_err(at)?;
        claim(&mut names, result_name(&item)).map_err(at)?;
        checks.push(item);
    }
    need(written.tags.len() <= MAX_TAGS, || {
        format!("a case takes at most {MAX_TAGS} tags")
    })?;
    let mut seen = BTreeSet::new();
    for tag in &written.tags {
        need(
            !tag.is_empty() && tag.len() <= MAX_TAG && !tag.chars().any(char::is_control),
            || format!("a tag must be 1 to {MAX_TAG} bytes of text without control characters"),
        )?;
        need(seen.insert(tag), || {
            format!("the tag `{}` is given twice", clean(tag, MAX_TAG))
        })?;
    }
    Ok(Case {
        id: written.id,
        input: written.input,
        messages: written.messages,
        expected: written.expected,
        workspace,
        checks,
        tags: written.tags,
        metadata: written.metadata,
        source: written.source,
    })
}

/// A case ID is 1 to 80 letters, digits, `.`, `_` or `-`, and starts with a letter or a
/// digit. It becomes part of the IDs of saved results, so it is kept to these.
fn id_ok(id: &str) -> bool {
    (1..=MAX_ID).contains(&id.len())
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

/// Fingerprint of a list of cases, over JSON with sorted keys.
pub fn digest(cases: &[Case]) -> String {
    let mut text = String::new();
    canonical(
        &serde_json::to_value(cases).unwrap_or(Value::Null),
        &mut text,
    );
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Reads the text of a dataset file. Returns every case, or every problem found (up to
/// [`MAX_PROBLEMS`]), never a part of each.
pub fn parse(text: &str) -> Result<Dataset, Vec<Problem>> {
    parse_with(text, &[])
}

/// The most names an app can register for its own checks.
pub const MAX_CUSTOM: usize = 200;

/// Checks the names an app registers its own checks under. A name is written like a case
/// ID (1 to 80 letters, digits, `.`, `_` or `-`, starting with a letter or a digit), is
/// not the name of a ready-made check, and is given once.
pub fn custom_names(names: &[String]) -> Result<(), Invalid> {
    need(names.len() <= MAX_CUSTOM, || {
        format!("an app can register at most {MAX_CUSTOM} checks of its own")
    })?;
    let mut seen = BTreeSet::new();
    for name in names {
        let shown = || clean(name, MAX_ID);
        need(id_ok(name), || {
            format!(
                "`{}` cannot be the name of a check: a name is 1 to {MAX_ID} letters, digits, `.`, `_` or `-`, and starts with a letter or a digit",
                shown()
            )
        })?;
        need(
            !scorers::is_check(name) && !file_scorers::is_file_check(name) && name != "judge",
            || {
                format!(
                    "`{}` is a ready-made check. Register your own check under another name",
                    shown()
                )
            },
        )?;
        need(seen.insert(name), || {
            format!("the check `{}` is registered twice", shown())
        })?;
    }
    Ok(())
}

/// Like [`parse`], for an app that has checks of its own. `custom` holds the names it
/// registered them under. A case may then list such a name as a check's `type`, with any
/// settings next to it; the case keeps the name and the settings, and the app's code runs
/// the check. A `type` that is neither ready-made nor in `custom` is a problem, as before.
///
/// The fingerprint covers the name and settings of such a check, not its code.
pub fn parse_with(text: &str, custom: &[String]) -> Result<Dataset, Vec<Problem>> {
    let whole = |message: String| {
        vec![Problem {
            line: 0,
            id: None,
            message,
        }]
    };
    if let Err(Invalid(message)) = custom_names(custom) {
        return Err(whole(message));
    }
    if text.len() > MAX_BYTES {
        return Err(whole(format!(
            "the dataset is {} bytes, and at most {MAX_BYTES} are read. Split it into several files, or move inline workspace files into folders (workspace.dir)",
            text.len()
        )));
    }
    let mut cases: Vec<Case> = Vec::new();
    let mut problems: Vec<Problem> = Vec::new();
    // The line each ID was first seen on.
    let mut ids: BTreeMap<String, usize> = BTreeMap::new();
    let mut lines = 0usize;
    let mut more = false;
    for (n, line) in text.trim_start_matches('\u{feff}').split('\n').enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        if problems.len() == MAX_PROBLEMS {
            more = true;
            break;
        }
        lines += 1;
        let line_number = n + 1;
        let mut problem = |id: Option<&str>, message: String| {
            problems.push(Problem {
                line: line_number,
                id: id.map(|id| clean(id, MAX_ID)),
                message,
            })
        };
        if lines > MAX_CASES {
            problem(
                None,
                format!("a dataset holds at most {MAX_CASES} cases; split it into several files"),
            );
            break;
        }
        let fields = match serde_json::from_str::<Value>(line) {
            Ok(Value::Object(fields)) => fields,
            Ok(_) => {
                problem(
                    None,
                    "a case is a JSON object, such as {\"id\": \"first\", \"input\": \"...\"}"
                        .into(),
                );
                continue;
            }
            Err(error) => {
                // The JSON reader counts lines inside the text it is given, which is always
                // one line here. Only the position in the line is of use.
                let said = error.to_string();
                let what = said.split(" at line ").next().unwrap_or_default();
                problem(
                    None,
                    format!(
                        "this line is not valid JSON ({what}, at character {}). Every case is one JSON object on one line",
                        error.column()
                    ),
                );
                continue;
            }
        };
        let id = fields.get("id").and_then(Value::as_str).map(str::to_owned);
        let written = match written(fields) {
            Ok(written) => written,
            Err(Invalid(message)) => {
                problem(id.as_deref(), message);
                continue;
            }
        };
        let id = written.id.clone();
        if !id_ok(&id) {
            problem(
                Some(&id),
                format!("`id` must be 1 to {MAX_ID} letters, digits, `.`, `_` or `-`, and start with a letter or a digit"),
            );
            continue;
        }
        if let Some(first) = ids.get(&id) {
            problem(
                Some(&id),
                format!("this `id` is already used on line {first}; every case needs its own"),
            );
            continue;
        }
        ids.insert(id.clone(), line_number);
        match case(written, custom) {
            Ok(case) => cases.push(case),
            Err(Invalid(message)) => problem(Some(&id), message),
        }
    }
    if more {
        problems.push(Problem {
            line: 0,
            id: None,
            message: format!(
                "there are more problems; only the first {MAX_PROBLEMS} are listed. Fix these and load the file again"
            ),
        });
    }
    if problems.is_empty() && cases.is_empty() {
        return Err(whole(
            "the dataset has no cases. Every case is one JSON object on its own line".into(),
        ));
    }
    if !problems.is_empty() {
        return Err(problems);
    }
    Ok(Dataset {
        schema_version: SCHEMA_VERSION,
        digest: digest(&cases),
        cases,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn problems(text: &str) -> Vec<Problem> {
        parse(text).expect_err("the text should be refused")
    }

    #[test]
    fn a_small_file_gives_its_cases_in_order() {
        let text = concat!(
            "\u{feff}",
            r#"{"id":"a","input":"Sort.","checks":[{"type":"finished"},{"type":"no_files_lost","optional":true},{"type":"tool_called","tool":"files.move_file","name":"moved"}],"tags":["smoke"]}"#,
            "\r\n\r\n",
            r#"{"input":"Sort again.","id":"b","expected":"Done.","workspace":{"dir":"fixtures\\b"},"metadata":{"kinds":3}}"#,
            "\n"
        );
        let dataset = parse(text).unwrap();
        assert_eq!(dataset.schema_version, 1);
        assert_eq!(dataset.cases.len(), 2);
        let a = &dataset.cases[0];
        assert_eq!((a.id.as_str(), a.input.as_str()), ("a", "Sort."));
        assert_eq!(a.checks[0].check, Some(Check::Finished {}));
        assert_eq!(a.checks[1].file_check, Some(FileCheck::NoFilesLost {}));
        assert!(a.checks[1].optional && !a.checks[0].optional);
        assert_eq!(a.checks[2].name.as_deref(), Some("moved"));
        let b = &dataset.cases[1];
        assert_eq!(
            b.workspace.as_ref().unwrap().dir.as_deref(),
            Some("fixtures/b")
        );
        assert_eq!(b.expected.as_deref(), Some("Done."));
        assert_eq!(b.metadata.as_ref().unwrap()["kinds"], 3);
        // A scoring call takes the checks as they are.
        assert_eq!(
            serde_json::to_value(&a.checks).unwrap(),
            json!([{"check":{"type":"finished"}},{"file_check":{"type":"no_files_lost"},"optional":true},{"check":{"type":"tool_called","tool":"files.move_file"},"name":"moved"}])
        );
    }

    #[test]
    fn the_fingerprint_follows_the_cases_and_not_the_spelling_of_the_file() {
        let one = parse("{\"id\":\"a\",\"input\":\"x\",\"tags\":[\"t\"]}\n").unwrap();
        let other =
            parse("\n  { \"tags\": [\"t\"], \"input\": \"x\", \"id\": \"a\" }  \r\n\n").unwrap();
        assert_eq!(one.digest, other.digest);
        assert_eq!(one.digest.len(), 64);
        assert_eq!(one.digest, digest(&one.cases));
        let changed = parse("{\"id\":\"a\",\"input\":\"y\",\"tags\":[\"t\"]}").unwrap();
        assert_ne!(one.digest, changed.digest);
    }

    #[test]
    fn every_problem_is_reported_with_its_line() {
        let text = [
            r#"{"id":"ok","input":"x"}"#,
            r#"{"id":"ok","input":"again"}"#,
            r#"not json"#,
            r#"["a list"]"#,
            r#"{"id":"no-input"}"#,
            r#"{"id":"typo","input":"x","chek":[]}"#,
            r#"{"id":"bad id!","input":"x"}"#,
            r#"{"id":"empty","input":"  "}"#,
            r#"{"id":"check","input":"x","checks":[{"type":"finished"},{"type":"tool_caled","tool":"t"}]}"#,
            r#"{"id":"pattern","input":"x","checks":[{"type":"reply_matches","pattern":"("}]}"#,
            r#"{"id":"twice","input":"x","checks":[{"type":"finished"},{"type":"finished"}]}"#,
            r#"{"id":"both","input":"x","workspace":{"dir":"a","files":[]}}"#,
            r#"{"id":"out","input":"x","workspace":{"dir":"../secrets"}}"#,
        ]
        .join("\n");
        let found = problems(&text);
        let lines: Vec<usize> = found.iter().map(|p| p.line).collect();
        assert_eq!(lines, (2..=13).collect::<Vec<_>>(), "{found:#?}");
        let message = |line: usize| found.iter().find(|p| p.line == line).unwrap();
        assert!(message(2).message.contains("already used on line 1"));
        assert_eq!(message(2).id.as_deref(), Some("ok"));
        assert!(message(3).message.contains("not valid JSON"));
        assert!(message(5).message.contains("needs an `input`"));
        assert!(message(6)
            .message
            .contains("`chek` is not a field of a case"));
        assert!(message(9)
            .message
            .starts_with("check 2: `tool_caled` is not a check. The checks are: reply_contains, "));
        assert!(message(9).message.ends_with(", files_unchanged, judge"));
        assert!(message(10).message.starts_with("check 1: "));
        assert!(message(11)
            .message
            .starts_with("check 2: two checks are both named finished"));
        assert!(message(12).message.contains("exactly one"));
        assert!(message(13).message.contains("stay inside its folder"));
        assert_eq!(
            message(9).to_string(),
            format!("line 9 (case check): {}", message(9).message)
        );
        let said = report(&found[..2]);
        assert!(said.starts_with("The dataset has 2 problems:\n  line 2 (case ok): this `id`"));
        assert!(said.contains("\n  line 3: this line is not valid JSON"));
        let folder = Problem {
            line: 0,
            id: Some("a".into()),
            message: "no folder".into(),
        };
        assert_eq!(
            report(&[folder]),
            "The dataset has 1 problem:\n  case a: no folder"
        );
    }

    #[test]
    fn inline_files_must_make_one_folder_on_every_system() {
        let with = |files: Value| {
            parse(&json!({"id":"a","input":"x","workspace":{"files":files}}).to_string())
        };
        let ok =
            with(json!([{"path":"notes\\a.txt","text":"one"},{"path":"notes/b.txt","text":""}]))
                .unwrap();
        let files = ok.cases[0]
            .workspace
            .as_ref()
            .unwrap()
            .files
            .as_ref()
            .unwrap();
        assert_eq!(files[0].path, "notes/a.txt");
        assert!(
            with(json!([])).is_ok(),
            "an empty folder is a starting point too"
        );
        for (files, part) in [
            (
                json!([{"path":"a.txt","text":""},{"path":"A.TXT","text":""}]),
                "twice",
            ),
            (
                json!([{"path":"a","text":""},{"path":"a/b.txt","text":""}]),
                "both as a file and as a folder",
            ),
            (
                json!([{"path":"a/b.txt","text":""},{"path":"A","text":""}]),
                "both as a file and as a folder",
            ),
            (json!([{"path":"/etc/passwd","text":""}]), "relative path"),
            (json!([{"path":"a/../b","text":""}]), "stay inside"),
            (
                json!([{"path":"c:/x","text":""}]),
                "cannot have on every system",
            ),
            (json!([{"path":"nul.txt","text":""}]), "device name"),
            (
                json!([{"path":"a./b","text":""}]),
                "ends in a space or a dot",
            ),
            (json!([{"path":"","text":""}]), "1 to 1024 bytes"),
        ] {
            let found = with(files.clone()).expect_err(&files.to_string());
            assert!(
                found[0].message.contains(part),
                "{files}: {}",
                found[0].message
            );
        }
    }

    #[test]
    fn limits_and_empty_files_are_said_plainly() {
        assert!(problems("")[0].message.contains("no cases"));
        assert!(problems("\n \n")[0].message.contains("no cases"));
        assert_eq!(problems("")[0].line, 0);
        let many: String = (0..MAX_PROBLEMS + 5).map(|_| "x\n").collect();
        let found = problems(&many);
        assert_eq!(found.len(), MAX_PROBLEMS + 1);
        assert!(found.last().unwrap().message.contains("more problems"));
        let tags = json!({"id":"a","input":"x","tags":["t","t"]}).to_string();
        assert!(problems(&tags)[0].message.contains("given twice"));
        let checks: Vec<Value> = (0..=scorers::MAX_ITEMS)
            .map(|n| json!({"type":"finished","name":format!("c{n}")}))
            .collect();
        let found = problems(&json!({"id":"a","input":"x","checks":checks}).to_string());
        assert!(found[0].message.contains("at most 200 checks"));
    }

    #[test]
    fn a_check_keeps_its_own_fields_strict() {
        assert!(check_item(json!({"type":"finished","extra":1})).is_err());
        assert!(check_item(json!({"type":"finished","name":7})).is_err());
        assert!(check_item(json!({"type":"finished","optional":"yes"})).is_err());
        assert!(check_item(json!("finished")).is_err());
        assert!(check_item(json!({"tool":"t"})).is_err());
        assert!(check_item(json!({"type":"file_exists"})).is_err());
        assert!(check_item(json!({"type":"file_exists","path":"a.txt"})).is_ok());
    }

    #[test]
    fn a_field_of_the_wrong_kind_is_named() {
        for (case, part) in [
            (json!({"id":7,"input":"x"}), "`id` must be a text"),
            (json!({"id":"a","input":["x"]}), "`input` must be a text"),
            (
                json!({"id":"a","input":"x","expected":1}),
                "`expected` must be a text",
            ),
            (
                json!({"id":"a","input":"x","workspace":"dir"}),
                "`workspace` must be an object",
            ),
            (
                json!({"id":"a","input":"x","workspace":{"dir":7}}),
                "workspace: invalid type",
            ),
            (
                json!({"id":"a","input":"x","workspace":{"files":[{"path":"a"}]}}),
                "workspace: missing field `text`",
            ),
            (
                json!({"id":"a","input":"x","checks":{"type":"finished"}}),
                "`checks` must be a list",
            ),
            (
                json!({"id":"a","input":"x","tags":"smoke"}),
                "`tags` must be a list of texts",
            ),
            (
                json!({"id":"a","input":"x","tags":[1]}),
                "`tags` must be a list of texts",
            ),
            (
                json!({"id":"a","input":"x","metadata":[]}),
                "`metadata` must be an object",
            ),
        ] {
            let found = problems(&case.to_string());
            assert!(
                found[0].message.contains(part),
                "{case}: {}",
                found[0].message
            );
        }
    }

    /// The two lists of type names are what tells a file check from a check on the record,
    /// so each must name every variant of its enum and nothing else.
    #[test]
    fn the_type_lists_name_every_check() {
        let variants = |said: String| -> Vec<String> {
            let listed = said.split("expected one of ").nth(1).unwrap().to_owned();
            listed
                .split(", ")
                .map(|name| name.trim_matches('`').to_owned())
                .collect()
        };
        let unknown = json!({"type": "no such check"});
        let record = serde_json::from_value::<Check>(unknown.clone()).unwrap_err();
        assert_eq!(variants(record.to_string()), scorers::TYPES);
        let files = serde_json::from_value::<FileCheck>(unknown).unwrap_err();
        assert_eq!(variants(files.to_string()), file_scorers::TYPES);
    }

    /// The cases every SDK runs (`harness/evals-conformance/dataset-cases.json`).
    #[test]
    fn the_shared_cases_hold() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../evals-conformance/dataset-cases.json"
        );
        let shared: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let cases = shared["cases"].as_array().unwrap();
        assert!(cases.len() >= 20);
        for case in cases {
            let (name, expect) = (&case["name"], &case["expect"]);
            let text = case["text"].as_str().unwrap();
            // The names the app registered for its own checks, when the case has any.
            let custom: Vec<String> = serde_json::from_value(case["custom"].clone())
                .ok()
                .unwrap_or_default();
            match parse_with(text, &custom) {
                Ok(dataset) => {
                    assert!(
                        expect["problems"].is_null(),
                        "{name}: read, but problems were expected"
                    );
                    assert_eq!(
                        serde_json::to_value(&dataset.cases).unwrap(),
                        expect["cases"],
                        "{name}"
                    );
                    assert_eq!(json!(dataset.digest), expect["digest"], "{name}");
                }
                Err(found) => {
                    assert!(!expect["problems"].is_null(), "{name}: refused, {found:?}");
                    assert_eq!(
                        serde_json::to_value(&found).unwrap(),
                        expect["problems"],
                        "{name}"
                    );
                }
            }
        }
    }

    #[test]
    fn an_app_can_name_its_own_checks() {
        let own = vec!["invoices_in_finance".to_owned(), "tone.polite".to_owned()];
        let text = r#"{"id":"a","input":"Sort.","checks":[{"type":"finished"},{"type":"invoices_in_finance","folder":"finance","optional":true},{"type":"tone.polite","name":"polite"}]}"#;
        let dataset = parse_with(text, &own).unwrap();
        let checks = &dataset.cases[0].checks;
        assert_eq!(
            serde_json::to_value(checks).unwrap(),
            json!([
                {"check":{"type":"finished"}},
                {"custom":{"type":"invoices_in_finance","settings":{"folder":"finance"}},"optional":true},
                {"custom":{"type":"tone.polite"},"name":"polite"},
            ])
        );
        // The fingerprint follows the name and the settings of such a check.
        let other = parse_with(&text.replace(r#":"finance""#, r#":"money""#), &own).unwrap();
        assert_ne!(dataset.digest, other.digest);
        // Without the registration the same file is refused, and the message names the line.
        let found = problems(text);
        assert_eq!(found.len(), 1);
        assert!(found[0]
            .message
            .starts_with("check 2: `invoices_in_finance` is not a check"));
        // A wrong name says which checks the app has.
        let found = parse_with(&text.replace("tone.polite", "tone.rude"), &own).unwrap_err();
        assert!(
            found[0]
                .message
                .ends_with("This app's own checks are: invoices_in_finance, tone.polite"),
            "{}",
            found[0].message
        );
        // Two results of one case cannot share a name.
        let twice = r#"{"id":"a","input":"Sort.","checks":[{"type":"tone.polite"},{"type":"tone.polite"}]}"#;
        assert!(parse_with(twice, &own).unwrap_err()[0]
            .message
            .contains("both named tone.polite"));
    }

    #[test]
    fn the_names_of_an_apps_checks_are_checked() {
        let refused = |names: &[&str]| {
            let names: Vec<String> = names.iter().map(|n| (*n).to_owned()).collect();
            let found = parse_with(r#"{"id":"a","input":"Sort."}"#, &names).unwrap_err();
            assert_eq!((found.len(), found[0].line), (1, 0));
            found[0].message.clone()
        };
        assert!(refused(&["finished"]).contains("`finished` is a ready-made check"));
        assert!(refused(&["no_files_lost"]).contains("is a ready-made check"));
        assert!(refused(&["my check"]).contains("cannot be the name of a check"));
        assert!(refused(&[""]).contains("cannot be the name of a check"));
        assert!(refused(&["mine", "mine"]).contains("registered twice"));
        let many: Vec<String> = (0..=MAX_CUSTOM).map(|n| format!("c{n}")).collect();
        let many: Vec<&str> = many.iter().map(String::as_str).collect();
        assert!(refused(&many).contains("at most 200 checks"));
    }

    #[test]
    fn a_case_gives_its_reference_answer_to_the_checks_that_compare_with_one() {
        let text = concat!(
            r#"{"id":"refund","input":"Refund A1.","expected":"Refund of $40 issued for A1.","metadata":{"facts":["A1","$40"]},"checks":[{"type":"matches_expected","mode":"contains"},{"type":"expected_overlap","min":0.3},{"type":"expected_facts"},{"type":"judge","rule":"Right refund.","reference":true}]}"#,
            "\n",
            r#"{"id":"own","input":"x","expected":"case text","checks":[{"type":"matches_expected","expected":"check text"},{"type":"expected_facts","facts":["kept"]}]}"#,
            "\n"
        );
        let dataset = parse(text).unwrap();
        let checks = &dataset.cases[0].checks;
        let expected = Some("Refund of $40 issued for A1.".to_owned());
        assert!(
            matches!(&checks[0].check, Some(Check::MatchesExpected { expected: e, .. }) if *e == expected)
        );
        assert!(
            matches!(&checks[1].check, Some(Check::ExpectedOverlap { expected: e, .. }) if *e == expected)
        );
        assert!(
            matches!(&checks[2].check, Some(Check::ExpectedFacts { facts, .. }) if *facts == ["A1", "$40"])
        );
        assert_eq!(checks[3].judge.as_ref().map(|j| j.reference), Some(true));
        // The judge is given the case's answer as its reference, ready to ask.
        assert_eq!(
            checks[3].judge.as_ref().and_then(|j| j.expected.as_deref()),
            Some("Refund of $40 issued for A1.")
        );
        let asked = crate::judge::rule_text(checks[3].judge.as_ref().unwrap()).unwrap();
        assert!(asked.contains("Refund of $40 issued for A1."), "{asked}");
        // A reference written in the check is the check's own.
        let own = &dataset.cases[1].checks;
        assert!(
            matches!(&own[0].check, Some(Check::MatchesExpected { expected: Some(e), .. }) if e == "check text")
        );
        assert!(
            matches!(&own[1].check, Some(Check::ExpectedFacts { facts, .. }) if *facts == ["kept"])
        );
        // A case without what the check compares with is refused before anything runs.
        for (line, words) in [
            (
                r#"{"id":"a","input":"x","checks":[{"type":"matches_expected"}]}"#,
                "case's `expected`",
            ),
            (
                r#"{"id":"a","input":"x","checks":[{"type":"expected_overlap"}]}"#,
                "case's `expected`",
            ),
            (
                r#"{"id":"a","input":"x","checks":[{"type":"expected_facts"}]}"#,
                "metadata.facts",
            ),
            (
                r#"{"id":"a","input":"x","metadata":{"facts":[1]},"checks":[{"type":"expected_facts"}]}"#,
                "list of texts",
            ),
            (
                r#"{"id":"a","input":"x","metadata":{"facts":[""]},"checks":[{"type":"expected_facts"}]}"#,
                "non-empty",
            ),
            (
                r#"{"id":"a","input":"x","checks":[{"type":"judge","rule":"r","reference":true}]}"#,
                "reads the case's `expected`",
            ),
            (
                r#"{"id":"a","input":"x","expected":"1 or 2","checks":[{"type":"matches_expected","mode":"number"}]}"#,
                "one number",
            ),
        ] {
            let found = problems(line);
            assert!(found[0].message.contains(words), "{line}: {:?}", found);
        }
    }
}
