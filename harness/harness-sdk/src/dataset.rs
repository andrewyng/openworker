//! A dataset file: the list of cases an app runs its agent on, kept next to its code.
//!
//! The file is text with one case per line, each line a JSON object (JSONL):
//!
//! ```json
//! {"id": "messy-downloads", "input": "Organize this directory.", "workspace": {"dir": "fixtures/messy"}, "checks": [{"type": "finished"}, {"type": "no_files_lost"}]}
//! ```
//!
//! [`load`] reads a file and checks every case, and every check in it, before anything is
//! run. A file with a problem is refused whole, and the error lists every problem with its
//! line. The rules are in `openworker-observability`, the same ones the engine applies for
//! every other SDK.
//!
//! A case's ready-made checks go into a scoring call with
//! [`Scorer::of_case`](crate::scoring::Scorer::of_case).
use crate::{Error, Result};
pub use openworker_observability::dataset::{
    check_item, check_item_with, custom_names, digest, parse, parse_with, report, Case, Dataset,
    File, Problem, Workspace,
};
use std::path::{Path, PathBuf};

/// A dataset read from a file.
#[derive(Clone, Debug, PartialEq)]
pub struct Loaded {
    pub dataset: Dataset,
    /// The folder of the dataset file. A case's `workspace.dir` is relative to it.
    pub dir: PathBuf,
}
impl Loaded {
    /// The folder a case starts from, when the case names one with `workspace.dir`. Copy it
    /// before a run: a run changes its folder.
    pub fn workspace_dir(&self, case: &Case) -> Option<PathBuf> {
        let dir = case.workspace.as_ref()?.dir.as_ref()?;
        Some(
            dir.split('/')
                .fold(self.dir.clone(), |at, part| at.join(part)),
        )
    }
}

/// Reads a dataset file.
///
/// Fails with `InvalidInput` when the file cannot be read, is not UTF-8 text, has a case
/// that is written wrongly, or names a `workspace.dir` that is not a folder next to it. The
/// message lists every problem. For the problems as data, read the text yourself and call
/// [`parse`].
pub fn load(path: impl AsRef<Path>) -> Result<Loaded> {
    load_named(path.as_ref(), &[])
}

/// Reads a dataset file whose cases may use checks of your own, written as code: a case
/// lists the name a check is registered under in `checks`, with any settings next to it.
/// A name that is neither a ready-made check nor registered is a problem, as in [`load`].
/// The runner ([`crate::evals`]) runs the code.
pub fn load_with(path: impl AsRef<Path>, checks: &crate::evals::Checks) -> Result<Loaded> {
    load_named(path.as_ref(), &checks.names())
}

/// The first part of `written` (a `workspace.dir`, parts joined by `/`) that is a link to
/// another place, looked up under `base`. A link would let a dataset file put files from
/// anywhere on the machine in front of an agent, so a starting folder cannot be one or be
/// reached through one. On Windows a junction counts as a link.
pub(crate) fn link_in(base: &Path, written: &str) -> Option<String> {
    let mut at = base.to_path_buf();
    let mut seen = Vec::new();
    for part in written.split('/') {
        at.push(part);
        seen.push(part);
        if std::fs::symlink_metadata(&at).is_ok_and(|m| m.file_type().is_symlink()) {
            return Some(seen.join("/"));
        }
    }
    None
}

fn load_named(path: &Path, custom: &[String]) -> Result<Loaded> {
    let text = std::fs::read_to_string(path).map_err(|error| {
        Error::InvalidInput(format!(
            "The dataset file {} cannot be read: {error}",
            path.display()
        ))
    })?;
    let dataset =
        parse_with(&text, custom).map_err(|problems| Error::InvalidInput(report(&problems)))?;
    let dir = match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.to_path_buf(),
        _ => PathBuf::from("."),
    };
    let loaded = Loaded { dataset, dir };
    let missing: Vec<Problem> = loaded
        .dataset
        .cases
        .iter()
        .filter_map(|case| {
            let folder = loaded.workspace_dir(case)?;
            let written = case.workspace.as_ref()?.dir.as_deref()?;
            let message = match link_in(&loaded.dir, written) {
                Some(link) => format!(
                    "the workspace folder `{written}` cannot be used: `{link}` is a link to another place, and a starting folder is plain files and folders next to the dataset file"
                ),
                None if !folder.is_dir() => format!(
                    "the workspace folder `{written}` was not found next to the dataset file"
                ),
                None => return None,
            };
            Some(Problem {
                line: 0,
                id: Some(case.id.clone()),
                message,
            })
        })
        .collect();
    if !missing.is_empty() {
        return Err(Error::InvalidInput(report(&missing)));
    }
    Ok(loaded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scoring::Scorer;

    #[test]
    fn a_file_is_loaded_with_its_folders_and_refused_with_every_problem() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("evals");
        std::fs::create_dir_all(dir.join("fixtures").join("messy").join("sub")).unwrap();
        let path = dir.join("cases.jsonl");
        std::fs::write(
            &path,
            concat!(
                r#"{"id":"messy","input":"Organize this directory.","workspace":{"dir":"fixtures/messy"},"checks":[{"type":"finished"},{"type":"no_files_lost","name":"kept","optional":true}],"tags":["smoke"]}"#,
                "\r\n",
                r#"{"id":"nested","input":"Again.","workspace":{"dir":"fixtures\\messy\\sub"}}"#,
                "\n",
                r#"{"id":"inline","input":"Again.","workspace":{"files":[{"path":"a.txt","text":"one"}]}}"#,
            ),
        )
        .unwrap();
        let loaded = load(&path).unwrap();
        assert_eq!(loaded.dir, dir);
        let cases = &loaded.dataset.cases;
        assert_eq!(cases.len(), 3);
        assert_eq!(
            loaded.workspace_dir(&cases[1]),
            Some(dir.join("fixtures").join("messy").join("sub"))
        );
        assert_eq!(loaded.workspace_dir(&cases[2]), None);
        assert_eq!(loaded.dataset.digest, digest(cases));
        // The checks of a case become scorers for a scoring call.
        assert_eq!(Scorer::of_case(&cases[0]).len(), 2);
        assert!(Scorer::of_case(&cases[1]).is_empty());

        std::fs::write(
            &path,
            concat!(
                r#"{"id":"gone","input":"x","workspace":{"dir":"fixtures/missing"}}"#,
                "\n",
                r#"{"id":"file","input":"x","workspace":{"dir":"cases.jsonl"}}"#,
            ),
        )
        .unwrap();
        assert_eq!(
            load(&path).unwrap_err(),
            Error::InvalidInput("The dataset has 2 problems:\n  case gone: the workspace folder `fixtures/missing` was not found next to the dataset file\n  case file: the workspace folder `cases.jsonl` was not found next to the dataset file".into())
        );
        std::fs::write(
            &path,
            "{\"id\":\"a\",\"input\":\"x\"}\n{\"id\":\"a\",\"input\":\"y\"}\n",
        )
        .unwrap();
        assert_eq!(
            load(&path).unwrap_err(),
            Error::InvalidInput("The dataset has 1 problem:\n  line 2 (case a): this `id` is already used on line 1; every case needs its own".into())
        );
        std::fs::write(&path, [0x7b, 0xff, 0xfe, 0x7d]).unwrap();
        assert!(matches!(load(&path), Err(Error::InvalidInput(m)) if m.contains("cannot be read")));
        assert!(
            matches!(load(dir.join("nowhere.jsonl")), Err(Error::InvalidInput(m)) if m.contains("cannot be read"))
        );
    }
}
