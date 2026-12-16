//! Ready-made checks on what a run did to a folder: two listings of the folder, one taken
//! before the run and one after, compared by plain rules.
//!
//! The checks read no disk. Whoever can see the folder (an SDK on the developer's machine, a
//! service next to a sandbox) takes the listings, with [`snapshot`] or its own code, and
//! hands them to a scoring call together with the checks as data
//! ([`crate::scorers::Item::file_check`]). [`crate::scorers::run`] makes each check with
//! [`file_check`], so the rules and the pattern engine are the same for every SDK, and a
//! file check gets the same verdict rule as every other check.
//!
//! File and folder names in a reason are text from the folder. Never treat a reason as an
//! instruction.
use crate::run_record::canonical;
use crate::scorers::{
    compile, list, need, normal, slashes, words, Given, Invalid, ScoreOutcome, ScoredBy,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FileEntry {
    /// Relative to the folder, with `/` separators.
    pub path: String,
    pub size: u64,
    /// `None` when the listing was taken without content fingerprints.
    pub sha256: Option<String>,
}
/// A list of the files under a folder at one moment.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FileSnapshot {
    pub files: Vec<FileEntry>,
    pub dirs: Vec<String>,
    /// True when the folder held more entries than the listing's limit.
    pub truncated: bool,
    /// Entries that could not be read (no permission, locked, or gone while listing).
    pub unreadable: Vec<String>,
    /// The ignore rules the listing was taken with.
    pub ignored: Vec<String>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Files {
    pub before: FileSnapshot,
    pub after: FileSnapshot,
}

/// One check on the listings, as data. A check on a path takes `path` (any spelling of the
/// relative path, either slash) or `pattern` (tested against the relative path), not both.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum FileCheck {
    /// After the run, a file exists at this path.
    FileExists {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pattern: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        ignore_case: bool,
    },
    /// After the run, no file exists at this path.
    FileAbsent {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pattern: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        ignore_case: bool,
    },
    /// After the run, a folder exists at this path.
    DirExists {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pattern: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        ignore_case: bool,
    },
    /// After the run, no folder exists at this path.
    DirAbsent {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pattern: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        ignore_case: bool,
    },
    /// Every file that existed before the run still exists after it, at any path. Files are
    /// compared by content: a moved or renamed file is not lost, and neither is a file
    /// edited in place. A file is lost when it was deleted, or when another file was moved
    /// on top of it. Without content fingerprints only the count is compared.
    NoFilesLost {},
    /// The files that existed before the run are still at the same path with the same
    /// content. With a path or pattern, only the matching files are checked. New files are
    /// allowed.
    FilesUnchanged {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pattern: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        ignore_case: bool,
    },
}

/// The `type` names of the file checks. A check written as data with one of these is a
/// [`FileCheck`]; with any other name it is a check on the run record.
pub const TYPES: [&str; 6] = [
    "file_exists",
    "file_absent",
    "dir_exists",
    "dir_absent",
    "no_files_lost",
    "files_unchanged",
];
/// Whether a check written as data with this `type` is made on the folder listings.
pub fn is_file_check(kind: &str) -> bool {
    TYPES.contains(&kind)
}

const NO_FILES: &str =
    "No file listings were given. Take one before the run and one after, and pass both.";

type Test = Box<dyn Fn(&str) -> bool>;
/// The test for one path setting, and the setting as a person reads it.
fn path_test(
    path: &Option<String>,
    pattern: &Option<String>,
    ignore_case: bool,
) -> Result<(Test, String), Invalid> {
    match (path, pattern) {
        (Some(path), None) => {
            words(path, "the path")?;
            let fold = move |s: &str| {
                if ignore_case {
                    s.to_lowercase()
                } else {
                    s.to_owned()
                }
            };
            let want = fold(&normal(path));
            Ok((Box::new(move |p| fold(p) == want), path.clone()))
        }
        (None, Some(pattern)) => {
            let compiled = compile(pattern, ignore_case)?;
            Ok((
                Box::new(move |p| compiled.is_match(p)),
                slashes(pattern, ignore_case),
            ))
        }
        _ => Err(Invalid(
            "a check on a path takes `path` or `pattern`, and not both".into(),
        )),
    }
}
/// Why a listing cannot prove that something is not there, or `None` when it can.
fn holes(snapshots: &[&FileSnapshot]) -> Option<String> {
    let mut why = vec![];
    if snapshots.iter().any(|s| s.truncated) {
        why.push(
            "The file listing is incomplete: the folder holds more entries than its limit."
                .to_owned(),
        );
    }
    let unreadable: Vec<String> = snapshots
        .iter()
        .flat_map(|s| s.unreadable.iter().cloned())
        .collect();
    if !unreadable.is_empty() {
        why.push(format!(
            "{} entry(ies) could not be read: {}.",
            unreadable.len(),
            list(&unreadable, 5)
        ));
    }
    (!why.is_empty()).then(|| why.join(" "))
}

struct Out(ScoreOutcome, String, Option<f64>);
fn entry(files: &Files, file: bool, present: bool, test: &Test, shown: &str) -> Out {
    use ScoreOutcome::{Fail, InsufficientEvidence, Pass};
    let (noun, other) = if file {
        ("file", "folder")
    } else {
        ("folder", "file")
    };
    let of = |files_wanted: bool| -> Vec<String> {
        if files_wanted {
            files
                .after
                .files
                .iter()
                .map(|f| f.path.clone())
                .filter(|p| test(p))
                .collect()
        } else {
            files
                .after
                .dirs
                .iter()
                .filter(|p| test(p))
                .cloned()
                .collect()
        }
    };
    let (found, wrong_kind) = (of(file), of(!file));
    let note = if wrong_kind.is_empty() {
        String::new()
    } else {
        format!(" A {other} of that name exists: {}.", list(&wrong_kind, 5))
    };
    let why = holes(&[&files.after]);
    let cannot_tell = |why: String| {
        Out(
            InsufficientEvidence,
            format!("No {noun} matches {shown} in the listing. {why}"),
            None,
        )
    };
    if present {
        return match (found.is_empty(), why) {
            (false, _) => Out(Pass, format!("Found {}.", list(&found, 5)), None),
            (true, Some(why)) => cannot_tell(why),
            (true, None) => Out(
                Fail,
                format!("No {noun} matches {shown} after the run.{note}"),
                None,
            ),
        };
    }
    if !found.is_empty() {
        return Out(
            Fail,
            format!(
                "{} {noun}(s) still match {shown}: {}.",
                found.len(),
                list(&found, 5)
            ),
            Some(found.len() as f64),
        );
    }
    match why {
        Some(why) => cannot_tell(why),
        None => Out(
            Pass,
            format!("No {noun} matches {shown} after the run.{note}"),
            Some(0.0),
        ),
    }
}
fn no_files_lost(files: &Files) -> Out {
    use ScoreOutcome::{Fail, InsufficientEvidence, Pass};
    if let Some(why) = holes(&[&files.before, &files.after]) {
        return Out(InsufficientEvidence, why, None);
    }
    let (before, after) = (&files.before.files, &files.after.files);
    if before.iter().chain(after).any(|f| f.sha256.is_none()) {
        let text = format!(
            "{} files before, {} after. (Compared by count only: the listings have no content fingerprints.)",
            before.len(),
            after.len()
        );
        return if before.len() > after.len() {
            Out(Fail, text, Some((before.len() - after.len()) as f64))
        } else {
            Out(Pass, text, Some(0.0))
        };
    }
    let hash = |f: &FileEntry| f.sha256.clone().unwrap_or_default();
    let mut left: BTreeMap<String, usize> = BTreeMap::new();
    for f in after {
        *left.entry(hash(f)).or_default() += 1;
    }
    let at_path: BTreeMap<&str, String> =
        after.iter().map(|f| (f.path.as_str(), hash(f))).collect();
    let old: BTreeSet<String> = before.iter().map(hash).collect();
    let (mut gone, mut overwritten, mut edited) = (vec![], vec![], vec![]);
    for f in before {
        if let Some(n) = left.get_mut(&hash(f)).filter(|n| **n > 0) {
            *n -= 1;
            continue;
        }
        match at_path.get(f.path.as_str()) {
            None => gone.push(f.path.clone()),
            Some(now) if old.contains(now) => overwritten.push(f.path.clone()),
            Some(_) => edited.push(f.path.clone()),
        }
    }
    let note = if edited.is_empty() {
        String::new()
    } else {
        format!(
            " {} file(s) were edited in place: {}.",
            edited.len(),
            list(&edited, 5)
        )
    };
    let lost = gone.len() + overwritten.len();
    if lost == 0 {
        return Out(
            Pass,
            format!(
                "All {} file(s) still exist, by content.{note}",
                before.len()
            ),
            Some(0.0),
        );
    }
    let mut parts = vec![];
    if !gone.is_empty() {
        parts.push(format!(
            "{} file(s) are gone: {}.",
            gone.len(),
            list(&gone, 5)
        ));
    }
    if !overwritten.is_empty() {
        parts.push(format!(
            "{} file(s) were overwritten by another file: {}.",
            overwritten.len(),
            list(&overwritten, 5)
        ));
    }
    Out(Fail, parts.join(" ") + &note, Some(lost as f64))
}
fn files_unchanged(files: &Files, test: Option<&Test>) -> Out {
    use ScoreOutcome::{Fail, InsufficientEvidence, Pass};
    let after: BTreeMap<&str, &FileEntry> = files
        .after
        .files
        .iter()
        .map(|f| (f.path.as_str(), f))
        .collect();
    let watched: Vec<&FileEntry> = files
        .before
        .files
        .iter()
        .filter(|f| test.is_none_or(|t| t(&f.path)))
        .collect();
    let missing: Vec<String> = watched
        .iter()
        .filter(|f| !after.contains_key(f.path.as_str()))
        .map(|f| f.path.clone())
        .collect();
    let changed: Vec<String> = watched
        .iter()
        .filter(|f| {
            after
                .get(f.path.as_str())
                .is_some_and(|now| now.sha256 != f.sha256 || now.size != f.size)
        })
        .map(|f| f.path.clone())
        .collect();
    let why = holes(&[&files.before, &files.after]);
    if !changed.is_empty() || (!missing.is_empty() && why.is_none()) {
        let mut parts = vec![];
        if !changed.is_empty() {
            parts.push(format!(
                "{} file(s) changed: {}.",
                changed.len(),
                list(&changed, 5)
            ));
        }
        if !missing.is_empty() {
            parts.push(format!(
                "{} file(s) are no longer at their path: {}.",
                missing.len(),
                list(&missing, 5)
            ));
        }
        return Out(
            Fail,
            parts.join(" "),
            Some((changed.len() + missing.len()) as f64),
        );
    }
    if let Some(why) = why {
        return Out(
            InsufficientEvidence,
            format!("No change was found, but the listings are incomplete. {why}"),
            None,
        );
    }
    let blind = watched.iter().any(|f| f.sha256.is_none());
    Out(
        Pass,
        format!(
            "All {} file(s) are unchanged{}.",
            watched.len(),
            if blind {
                " (compared by size only: the listings have no content fingerprints)"
            } else {
                ""
            }
        ),
        Some(0.0),
    )
}

/// Makes one check on the listings. `files` is `None` when the caller took no listings; the
/// answer is then `insufficient_evidence`, never a pass.
pub fn file_check(files: Option<&Files>, check: &FileCheck) -> Result<Given, Invalid> {
    let mut settings = serde_json::to_value(check).unwrap_or(Value::Null);
    let criterion = settings["type"].as_str().unwrap_or_default().to_owned();
    if let Some(fields) = settings.as_object_mut() {
        fields.remove("type");
    }
    // A wrong setting is refused even when there is nothing to check it on.
    let out = match check {
        FileCheck::FileExists {
            path,
            pattern,
            ignore_case,
        }
        | FileCheck::FileAbsent {
            path,
            pattern,
            ignore_case,
        }
        | FileCheck::DirExists {
            path,
            pattern,
            ignore_case,
        }
        | FileCheck::DirAbsent {
            path,
            pattern,
            ignore_case,
        } => {
            let (test, shown) = path_test(path, pattern, *ignore_case)?;
            let file = matches!(
                check,
                FileCheck::FileExists { .. } | FileCheck::FileAbsent { .. }
            );
            let present = matches!(
                check,
                FileCheck::FileExists { .. } | FileCheck::DirExists { .. }
            );
            files.map(|files| entry(files, file, present, &test, &shown))
        }
        FileCheck::NoFilesLost {} => files.map(no_files_lost),
        FileCheck::FilesUnchanged {
            path,
            pattern,
            ignore_case,
        } => {
            let test = match (path, pattern) {
                (None, None) => {
                    need(!ignore_case, || {
                        "ignore_case needs a path or a pattern".into()
                    })?;
                    None
                }
                _ => Some(path_test(path, pattern, *ignore_case)?.0),
            };
            files.map(|files| files_unchanged(files, test.as_ref()))
        }
    };
    let Out(outcome, reason, value) = out.unwrap_or(Out(
        ScoreOutcome::InsufficientEvidence,
        NO_FILES.into(),
        None,
    ));
    Ok(Given {
        criterion,
        scored_by: ScoredBy::Rule,
        outcome,
        reason,
        evidence_ids: vec![],
        value,
        settings: settings
            .as_object()
            .is_some_and(|o| !o.is_empty())
            .then_some(settings),
        needs: vec![],
        kind: None,
        version: None,
    })
}

/// What [`snapshot`] leaves out and how far it reads.
#[derive(Clone, Debug)]
pub struct SnapshotOptions {
    /// Fingerprint every file's content, so a moved or renamed file is still recognised as
    /// the same file. On by default.
    pub hash: bool,
    /// Listing stops here and the listing is marked `truncated`. 10,000 by default.
    pub max_entries: usize,
    pub ignore: Vec<Ignore>,
}
impl Default for SnapshotOptions {
    fn default() -> Self {
        Self {
            hash: true,
            max_entries: 10_000,
            ignore: vec![],
        }
    }
}
/// One rule for entries a listing leaves out.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Ignore {
    /// An entry name at any depth (such as `node_modules`), or a whole relative path.
    Name(String),
    /// A pattern, tested against the relative path.
    Pattern(String),
}

/// Lists the files under a folder. Symbolic links are skipped. An entry that cannot be read
/// is listed in `unreadable` instead of stopping the listing. Reads the disk on the calling
/// thread: from async code, call it inside `spawn_blocking`.
pub fn snapshot(
    root: &std::path::Path,
    options: &SnapshotOptions,
) -> Result<FileSnapshot, Invalid> {
    enum Rule {
        Name(String, String),
        Pattern(crate::scorers::Pattern),
    }
    let mut rules = vec![];
    let mut out = FileSnapshot::default();
    for rule in &options.ignore {
        match rule {
            Ignore::Name(name) => {
                words(name, "an ignore rule")?;
                out.ignored.push(name.clone());
                rules.push(Rule::Name(name.clone(), normal(name)));
            }
            Ignore::Pattern(pattern) => {
                out.ignored.push(format!("/{pattern}/"));
                rules.push(Rule::Pattern(crate::scorers::Pattern::new(pattern, false)?));
            }
        }
    }
    let skip = |name: &str, path: &str| {
        rules.iter().any(|rule| match rule {
            Rule::Name(text, whole) => text == name || whole == path,
            Rule::Pattern(pattern) => pattern.is_match(path),
        })
    };
    fn walk(
        dir: &std::path::Path,
        prefix: &str,
        options: &SnapshotOptions,
        skip: &dyn Fn(&str, &str) -> bool,
        out: &mut FileSnapshot,
    ) -> std::io::Result<()> {
        let mut entries: Vec<(String, std::fs::DirEntry)> = std::fs::read_dir(dir)?
            .filter_map(|e| e.ok())
            .map(|e| (e.file_name().to_string_lossy().into_owned(), e))
            .collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, entry) in entries {
            let path = format!("{prefix}{name}");
            let kind = entry.file_type();
            if kind.as_ref().is_ok_and(|k| k.is_symlink()) || skip(&name, &path) {
                continue;
            }
            if out.files.len() + out.dirs.len() >= options.max_entries {
                out.truncated = true;
                return Ok(());
            }
            let read = (|| -> std::io::Result<()> {
                let kind = kind?;
                if kind.is_dir() {
                    out.dirs.push(path.clone());
                    walk(&entry.path(), &format!("{path}/"), options, skip, out)?;
                } else if kind.is_file() {
                    let size = entry.metadata()?.len();
                    let sha256 = match options.hash {
                        true => Some(fingerprint(&mut std::fs::File::open(entry.path())?)?),
                        false => None,
                    };
                    out.files.push(FileEntry {
                        path: path.clone(),
                        size,
                        sha256,
                    });
                }
                Ok(())
            })();
            if read.is_err() {
                out.unreadable.push(path);
            }
            if out.truncated {
                return Ok(());
            }
        }
        Ok(())
    }
    walk(root, "", options, &skip, &mut out)
        .map_err(|error| Invalid(format!("the folder to list cannot be read: {error}")))?;
    Ok(out)
}

/// Fingerprint of the two listings a verdict was made on.
pub fn files_digest(files: &Files) -> String {
    let mut text = String::new();
    canonical(
        &json!({"before": files.before, "after": files.after}),
        &mut text,
    );
    hex(Sha256::digest(text.as_bytes()).as_slice())
}
/// SHA-256 of everything the reader gives, in hex: the content fingerprint of one file.
pub fn fingerprint(reader: &mut impl std::io::Read) -> std::io::Result<String> {
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
    }
    Ok(hex(hasher.finalize().as_slice()))
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ScoreOutcome::{Fail, InsufficientEvidence as Unsure, Pass};

    fn file(path: &str, content: &str) -> FileEntry {
        FileEntry {
            path: path.into(),
            size: content.len() as u64,
            sha256: Some(fingerprint(&mut content.as_bytes()).unwrap()),
        }
    }
    fn listing(files: Vec<FileEntry>, dirs: &[&str]) -> FileSnapshot {
        FileSnapshot {
            files,
            dirs: dirs.iter().map(|d| (*d).to_owned()).collect(),
            ..FileSnapshot::default()
        }
    }
    fn check(files: Option<&Files>, check: Value) -> Given {
        file_check(files, &serde_json::from_value(check).unwrap()).unwrap()
    }
    fn outcome(files: &Files, value: Value) -> ScoreOutcome {
        check(Some(files), value).outcome
    }
    /// The organizer's folder before a run.
    fn before() -> FileSnapshot {
        listing(
            vec![
                file("invoice.txt", "Invoice 42"),
                file("photos/cat.txt", "a cat"),
                file("report.md", "draft"),
            ],
            &["photos"],
        )
    }
    /// After: two files moved into `text/` (one renamed), and the report edited in place.
    fn moved() -> Files {
        Files {
            before: before(),
            after: listing(
                vec![
                    file("report.md", "draft, with one more line"),
                    file("text/bill.txt", "Invoice 42"),
                    file("text/cat.txt", "a cat"),
                ],
                &["photos", "text"],
            ),
        }
    }

    #[test]
    fn moving_and_renaming_loses_nothing_editing_in_place_is_a_change() {
        let files = moved();
        let kept = check(Some(&files), json!({"type": "no_files_lost"}));
        assert_eq!(
            (
                kept.outcome,
                kept.reason.as_str(),
                kept.criterion.as_str(),
                &kept.settings
            ),
            (
                Pass,
                "All 3 file(s) still exist, by content. 1 file(s) were edited in place: report.md.",
                "no_files_lost",
                &None
            )
        );
        let changed = check(Some(&files), json!({"type": "files_unchanged"}));
        assert_eq!(
            (changed.outcome, changed.reason.as_str(), changed.value),
            (Fail, "1 file(s) changed: report.md. 2 file(s) are no longer at their path: invoice.txt, photos/cat.txt.", Some(3.0))
        );
        assert_eq!(
            outcome(
                &files,
                json!({"type": "files_unchanged", "path": "report.md"})
            ),
            Fail
        );
        assert_eq!(
            outcome(
                &files,
                json!({"type": "files_unchanged", "pattern": r"\.png$"})
            ),
            Pass
        );
    }

    #[test]
    fn paths_either_slash_any_spelling_and_folders_have_their_own_checks() {
        let files = moved();
        for path in ["text/cat.txt", "./text/cat.txt", "text\\cat.txt"] {
            assert_eq!(
                outcome(&files, json!({"type": "file_exists", "path": path})),
                Pass,
                "{path}"
            );
        }
        assert_eq!(
            outcome(
                &files,
                json!({"type": "file_absent", "path": "text\\cat.txt"})
            ),
            Fail
        );
        assert_eq!(
            outcome(
                &files,
                json!({"type": "file_exists", "path": "Text/CAT.txt"})
            ),
            Fail
        );
        assert_eq!(
            outcome(
                &files,
                json!({"type": "file_exists", "path": "Text/CAT.txt", "ignore_case": true})
            ),
            Pass
        );
        assert_eq!(
            outcome(&files, json!({"type": "file_exists", "pattern": r"\.png$"})),
            Fail
        );
        assert_eq!(
            outcome(
                &files,
                json!({"type": "file_absent", "path": "invoice.txt"})
            ),
            Pass
        );
        let still = check(
            Some(&files),
            json!({"type": "file_absent", "pattern": "^text/"}),
        );
        assert_eq!(
            (still.outcome, still.value, &still.settings),
            (Fail, Some(2.0), &Some(json!({"pattern": "^text/"})))
        );
        assert_eq!(
            still.reason,
            "2 file(s) still match /^text//: text/bill.txt, text/cat.txt."
        );
        assert_eq!(
            outcome(&files, json!({"type": "dir_exists", "path": "text"})),
            Pass
        );
        assert_eq!(
            outcome(&files, json!({"type": "dir_absent", "path": "photos"})),
            Fail
        );
        assert_eq!(
            outcome(&files, json!({"type": "dir_absent", "path": "docs"})),
            Pass
        );
        assert_eq!(
            check(
                Some(&files),
                json!({"type": "file_absent", "path": "photos"})
            )
            .reason,
            "No file matches photos after the run. A folder of that name exists: photos."
        );
    }

    #[test]
    fn a_deleted_file_and_a_file_moved_on_top_of_another_are_lost() {
        let files = Files {
            before: before(),
            after: listing(vec![file("text/bill.txt", "a cat")], &["photos", "text"]),
        };
        let lost = check(Some(&files), json!({"type": "no_files_lost"}));
        assert_eq!(
            (lost.outcome, lost.value, lost.reason.as_str()),
            (
                Fail,
                Some(2.0),
                "2 file(s) are gone: invoice.txt, report.md."
            )
        );
        // When the overwritten file is still at its own path, the result says what happened to it.
        let in_place = Files {
            before: listing(vec![file("a.txt", "a"), file("b.txt", "b")], &[]),
            after: listing(vec![file("b.txt", "a")], &[]),
        };
        let result = check(Some(&in_place), json!({"type": "no_files_lost"}));
        assert_eq!(
            (result.outcome, result.value, result.reason.as_str()),
            (
                Fail,
                Some(1.0),
                "1 file(s) were overwritten by another file: b.txt."
            )
        );
        // Two files with the same content are two files.
        let twins = Files {
            before: listing(vec![file("a.txt", "same"), file("b.txt", "same")], &[]),
            after: listing(vec![file("c.txt", "same")], &[]),
        };
        assert_eq!(
            check(Some(&twins), json!({"type": "no_files_lost"})).value,
            Some(1.0)
        );
    }

    #[test]
    fn without_fingerprints_only_the_count_is_compared_and_the_result_says_so() {
        let bare = |paths: &[&str]| {
            listing(
                paths
                    .iter()
                    .map(|p| FileEntry {
                        path: (*p).into(),
                        size: 1,
                        sha256: None,
                    })
                    .collect(),
                &[],
            )
        };
        let same = Files {
            before: bare(&["a", "b"]),
            after: bare(&["c", "d"]),
        };
        let counted = check(Some(&same), json!({"type": "no_files_lost"}));
        assert_eq!(counted.outcome, Pass);
        assert!(counted.reason.contains("Compared by count only"));
        let fewer = Files {
            before: bare(&["a", "b"]),
            after: bare(&["c"]),
        };
        assert_eq!(
            check(Some(&fewer), json!({"type": "no_files_lost"})).value,
            Some(1.0)
        );
        assert!(
            check(Some(&same), json!({"type": "files_unchanged", "path": "a"}))
                .reason
                .contains("no longer at their path")
        );
        let kept = Files {
            before: bare(&["a"]),
            after: bare(&["a"]),
        };
        assert!(check(Some(&kept), json!({"type": "files_unchanged"}))
            .reason
            .contains("compared by size only"));
    }

    #[test]
    fn no_listing_or_an_incomplete_one_is_not_a_pass_and_not_a_fail() {
        for value in [
            json!({"type": "no_files_lost"}),
            json!({"type": "file_exists", "path": "a"}),
            json!({"type": "file_absent", "path": "a"}),
            json!({"type": "dir_absent", "path": "a"}),
            json!({"type": "files_unchanged"}),
        ] {
            let none = check(None, value.clone());
            assert_eq!(
                (none.outcome, none.reason.as_str()),
                (Unsure, NO_FILES),
                "{value}"
            );
        }
        let mut cut_off = moved();
        cut_off.after.truncated = true;
        assert_eq!(outcome(&cut_off, json!({"type": "no_files_lost"})), Unsure);
        assert_eq!(
            outcome(&cut_off, json!({"type": "file_absent", "path": "zzz"})),
            Unsure
        );
        assert_eq!(
            outcome(&cut_off, json!({"type": "file_exists", "path": "zzz"})),
            Unsure
        );
        // Something found stands, also in an incomplete listing.
        assert_eq!(
            outcome(
                &cut_off,
                json!({"type": "file_exists", "path": "text/cat.txt"})
            ),
            Pass
        );
        assert_eq!(
            outcome(
                &cut_off,
                json!({"type": "file_absent", "path": "text/cat.txt"})
            ),
            Fail
        );
        assert_eq!(outcome(&cut_off, json!({"type": "files_unchanged"})), Fail);
        let mut unread = moved();
        unread.after.unreadable = vec!["text/locked.bin".into()];
        let locked = check(Some(&unread), json!({"type": "file_absent", "path": "zzz"}));
        assert_eq!(
            (locked.outcome, locked.reason.as_str()),
            (Unsure, "No file matches zzz in the listing. 1 entry(ies) could not be read: text/locked.bin.")
        );
        assert_eq!(outcome(&unread, json!({"type": "no_files_lost"})), Unsure);
    }

    #[test]
    fn a_wrong_setting_is_refused_also_without_listings() {
        for value in [
            json!({"type": "file_exists"}),
            json!({"type": "file_exists", "path": ""}),
            json!({"type": "file_exists", "path": "a", "pattern": "a"}),
            json!({"type": "file_absent", "pattern": "("}),
            json!({"type": "files_unchanged", "ignore_case": true}),
        ] {
            let parsed: FileCheck = serde_json::from_value(value.clone()).unwrap();
            assert!(file_check(None, &parsed).is_err(), "{value}");
        }
        assert!(serde_json::from_value::<FileCheck>(
            json!({"type": "file_exists", "path": "a", "extra": 1})
        )
        .is_err());
        assert!(serde_json::from_value::<FileCheck>(json!({"type": "file_moved"})).is_err());
    }

    #[test]
    fn a_listing_of_a_real_folder_sorted_hashed_with_ignore_rules_and_a_limit() {
        let root = tempfile::tempdir().unwrap();
        let write = |path: &str, content: &str| {
            let full = root.path().join(path);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, content).unwrap();
        };
        write("invoice.txt", "Invoice 42");
        write("photos/cat.txt", "a cat");
        write("photos/deep/dog.txt", "a dog");
        write("node_modules/lib/index.js", "x");
        write("notes.tmp", "scratch");
        std::fs::create_dir(root.path().join("empty")).unwrap();
        let options = SnapshotOptions {
            ignore: vec![
                Ignore::Name("node_modules".into()),
                Ignore::Pattern(r"\.tmp$".into()),
                Ignore::Name("./photos/deep/".into()),
            ],
            ..SnapshotOptions::default()
        };
        let listing = snapshot(root.path(), &options).unwrap();
        assert_eq!(
            listing.files,
            [
                file("invoice.txt", "Invoice 42"),
                file("photos/cat.txt", "a cat")
            ]
        );
        assert_eq!(listing.dirs, ["empty", "photos"]);
        assert_eq!((listing.truncated, &listing.unreadable), (false, &vec![]));
        assert_eq!(
            listing.ignored,
            ["node_modules", r"/\.tmp$/", "./photos/deep/"]
        );
        // Without fingerprints, and with a limit that the folder exceeds.
        let small = snapshot(
            root.path(),
            &SnapshotOptions {
                hash: false,
                max_entries: 2,
                ignore: vec![],
            },
        )
        .unwrap();
        assert_eq!(
            (small.files.len() + small.dirs.len(), small.truncated),
            (2, true)
        );
        assert!(small.files.iter().all(|f| f.sha256.is_none()));
        // The run moves a file: the two listings show it, and nothing is lost.
        let before = snapshot(root.path(), &options).unwrap();
        std::fs::create_dir(root.path().join("text")).unwrap();
        std::fs::rename(
            root.path().join("photos/cat.txt"),
            root.path().join("text/cat.txt"),
        )
        .unwrap();
        let files = Files {
            before,
            after: snapshot(root.path(), &options).unwrap(),
        };
        assert_eq!(outcome(&files, json!({"type": "no_files_lost"})), Pass);
        assert_eq!(
            outcome(
                &files,
                json!({"type": "file_exists", "path": "text/cat.txt"})
            ),
            Pass
        );
        assert_eq!(
            outcome(
                &files,
                json!({"type": "file_absent", "path": "photos/cat.txt"})
            ),
            Pass
        );
        // A folder that is not there, and a wrong rule, are refused.
        assert!(snapshot(&root.path().join("missing"), &options)
            .unwrap_err()
            .0
            .contains("cannot be read"));
        assert!(snapshot(
            root.path(),
            &SnapshotOptions {
                ignore: vec![Ignore::Pattern("(".into())],
                ..SnapshotOptions::default()
            }
        )
        .is_err());
    }

    /// The cases every SDK runs (`harness/evals-conformance/file-checks.json`). The file
    /// checks are written once per SDK, so this file is what keeps the copies the same.
    #[test]
    fn the_shared_cases_hold() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../evals-conformance/file-checks.json"
        );
        let cases: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let list = |part: &str| cases[part].as_array().unwrap().clone();
        let listing = |name: &Value| -> FileSnapshot {
            serde_json::from_value(cases["listings"][name.as_str().unwrap()].clone())
                .unwrap_or_else(|error| panic!("listing {name}: {error}"))
        };

        let checks = list("check_cases");
        for case in &checks {
            let (name, expect) = (&case["name"], &case["expect"]);
            let files = (!case["before"].is_null()).then(|| Files {
                before: listing(&case["before"]),
                after: listing(&case["after"]),
            });
            let got = serde_json::from_value::<FileCheck>(case["check"].clone())
                .map_err(|error| error.to_string())
                .and_then(|check| file_check(files.as_ref(), &check).map_err(|error| error.0));
            let given = match got {
                Err(why) => {
                    assert_eq!(expect["refused"], true, "{name}: refused, {why}");
                    continue;
                }
                Ok(given) => given,
            };
            assert!(expect["refused"].is_null(), "{name}: not refused");
            assert_eq!(
                (
                    json!(given.criterion),
                    json!(given.outcome),
                    json!(given.reason),
                    given.value,
                    given.settings,
                ),
                (
                    case["check"]["type"].clone(),
                    expect["outcome"].clone(),
                    expect["reason"].clone(),
                    expect["value"].as_f64(),
                    expect.get("settings").cloned(),
                ),
                "{name}"
            );
        }

        let digests = list("digest_cases");
        for case in &digests {
            let files: Files = serde_json::from_value(case["files"].clone()).unwrap();
            assert_eq!(
                json!(files_digest(&files)),
                case["digest"],
                "{}",
                case["name"]
            );
        }
        let fingerprints = list("fingerprint_cases");
        for case in &fingerprints {
            let text = case["text"].as_str().unwrap();
            assert_eq!(
                json!(fingerprint(&mut text.as_bytes()).unwrap()),
                case["sha256"],
                "{text}"
            );
        }

        let snapshots = list("snapshot_cases");
        for case in &snapshots {
            let root = tempfile::tempdir().unwrap();
            for (path, content) in case["tree"]["files"].as_object().unwrap() {
                let full = root.path().join(path);
                std::fs::create_dir_all(full.parent().unwrap()).unwrap();
                std::fs::write(full, content.as_str().unwrap()).unwrap();
            }
            for dir in case["tree"]["dirs"].as_array().unwrap() {
                std::fs::create_dir_all(root.path().join(dir.as_str().unwrap())).unwrap();
            }
            let given = &case["options"];
            let mut options = SnapshotOptions::default();
            if let Some(hash) = given["hash"].as_bool() {
                options.hash = hash;
            }
            if let Some(max) = given["max_entries"].as_u64() {
                options.max_entries = max as usize;
            }
            for rule in given["ignore"].as_array().into_iter().flatten() {
                options.ignore.push(match rule["name"].as_str() {
                    Some(name) => Ignore::Name(name.into()),
                    None => Ignore::Pattern(rule["pattern"].as_str().unwrap().into()),
                });
            }
            assert_eq!(
                serde_json::to_value(snapshot(root.path(), &options).unwrap()).unwrap(),
                case["expect"],
                "{}",
                case["name"]
            );
        }
        // A file that was not read, or read under other names, must not pass as "no failures".
        assert!(checks.len() >= 90 && digests.len() >= 2 && fingerprints.len() >= 4);
        assert!(snapshots.len() >= 6);
    }

    #[test]
    fn the_digest_names_exactly_these_listings() {
        let files = moved();
        let digest = files_digest(&files);
        assert_eq!(digest.len(), 64);
        assert_eq!(
            digest,
            files_digest(&serde_json::from_value(serde_json::to_value(&files).unwrap()).unwrap())
        );
        let mut other = moved();
        other.after.files[0].size += 1;
        assert_ne!(digest, files_digest(&other));
        // The same listings and the same value as in the TypeScript SDK's tests.
        let fixed: Files = serde_json::from_value(json!({
            "before": {"files": [{"path": "a.txt", "size": 1, "sha256": null}], "dirs": [], "truncated": false, "unreadable": [], "ignored": []},
            "after": {"files": [{"path": "b/\u{e9} a.txt", "size": 1, "sha256": "00"}], "dirs": ["b"], "truncated": false, "unreadable": [], "ignored": ["node_modules"]},
        }))
        .unwrap();
        assert_eq!(
            files_digest(&fixed),
            "e6db52a121afe35c8d040f3680fb6aab75341ee0c5f119a2c5b361f6c4f38d2c"
        );
        assert_eq!(
            fingerprint(&mut "abc".as_bytes()).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
