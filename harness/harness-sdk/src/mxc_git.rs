//! Prepare the checkout in the MXC process so host credentials and host Git
//! configuration never enter an assignment. Only an OpenShell placeholder may
//! be saved in the checkout, scoped to the operator's GitHub repository.
use anyhow::{ensure, Context, Result};
use base64::Engine;
use openworker_runtime::{platform::windows::configure_mxc_roots, resource_policy::checked_path};
use std::{
    io::ErrorKind,
    path::{Component, Path},
    process::Command,
};

pub(crate) fn prepare(args: &[String]) -> Result<()> {
    let [root, directory, executable, repository] = args else {
        anyhow::bail!("Expected MXC root, checkout, Git executable and repository")
    };
    let root = Path::new(root);
    configure_mxc_roots(&[root])?;
    let executable = Path::new(executable);
    ensure!(
        executable.is_absolute()
            && executable
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.eq_ignore_ascii_case("git.exe"))
            && !executable.canonicalize()?.starts_with(root.canonicalize()?),
        "Stage the MXC Git executable outside the writable workspace"
    );
    let directory = Path::new(directory);
    let below = directory.strip_prefix(root.join(".openworker").join("github"))?;
    ensure!(
        below.components().count() == 2
            && below
                .components()
                .all(|c| matches!(c, Component::Normal(_)))
            && below.iter().all(|p| p
                .to_str()
                .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit()))),
        "Invalid assignment checkout"
    );
    let parts = repository.split('/').collect::<Vec<_>>();
    ensure!(
        parts.len() == 2
            && parts.iter().all(|p| !p.is_empty()
                && *p != "."
                && *p != ".."
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))),
        "Invalid GitHub repository"
    );
    let mut path = root.to_owned();
    for part in directory.strip_prefix(root)?.iter() {
        path.push(part);
        match std::fs::create_dir(&path) {
            Ok(()) => (),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e.into()),
        }
        ensure!(checked_path(&path)?.is_dir(), "Expected checkout directory");
    }
    let git = |args: &[&str]| -> Result<()> {
        let status = Command::new(executable)
            .current_dir(directory)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "NUL")
            .env("GIT_TERMINAL_PROMPT", "0")
            .args(["-c", "core.hooksPath=NUL"])
            .args(args)
            .status()
            .context("Start Git in MXC")?;
        ensure!(status.success(), "MXC Git checkout configuration failed");
        Ok(())
    };
    git(&["init", "--quiet", "--template=", "."])?;
    let url = format!("https://github.com/{repository}.git");
    git(&["config", "--local", "core.hooksPath", "NUL"])?;
    git(&["config", "--local", "http.followRedirects", "false"])?;
    if let Some(key) = std::env::var_os("GITHUB_TOKEN") {
        let key = key
            .to_str()
            .context("Invalid GitHub credential placeholder")?;
        ensure!(
            key.strip_prefix("openshell:resolve:env:").is_some_and(
                |k| !k.is_empty() && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            ),
            "MXC Git requires a gateway credential placeholder"
        );
        let binding =
            base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{key}"));
        git(&[
            "config",
            "--local",
            &format!("http.{url}.extraHeader"),
            &format!("Authorization: Basic {binding}"),
        ])?;
    }
    if let Ok(ca) = std::env::var("CURL_CA_BUNDLE") {
        ensure!(Path::new(&ca).is_absolute(), "Expected a sandbox CA file");
        git(&["config", "--local", "http.sslBackend", "openssl"])?;
        git(&["config", "--local", &format!("http.{url}.sslCAInfo"), &ca])?;
    }
    Ok(())
}
