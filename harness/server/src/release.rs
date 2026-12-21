//! A signed, data-only envelope. Never unpack caller-provided paths.
use super::*;
use openworker_sdk::project::{ProjectBindings, Source};
use ring::{
    rand::SystemRandom,
    signature::{Ed25519KeyPair, KeyPair, UnparsedPublicKey, ED25519},
};
use std::{fs, io::Write, path::Path as FilePath};
const VERSION: &str = env!("CARGO_PKG_VERSION");

fn write_new(path: &FilePath, data: &[u8]) -> Result<()> {
    let mut opts = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.create_new(true).write(true).open(path)?;
    file.write_all(data)?;
    file.sync_all()?;
    Ok(())
}
fn read(path: &FilePath) -> Result<Vec<u8>> {
    ensure!(
        fs::symlink_metadata(path)?.is_file() && path.metadata()?.len() <= 8_000_000,
        "Expected regular file up to 8 MB"
    );
    Ok(fs::read(path)?)
}
fn manifest(src: &Source, b: &ProjectBindings) -> Result<Value> {
    let p = src.resolve(b)?;
    let revisions: Vec<Value> = p
        .definitions
        .iter()
        .map(|((a, v), def)| json!([a, v, def.digest]))
        .collect();
    Ok(json!({"format":"openworker.signed/v1","sdk":VERSION,"runtime":src,"revisions":revisions}))
}
fn verify(data: &[u8], bindings: &ProjectBindings, pk: &[u8]) -> Result<(Source, String)> {
    ensure!(data.len() > 64, "Truncated bundle");
    let (sig, body) = data.split_at(64);
    UnparsedPublicKey::new(&ED25519, pk)
        .verify(body, sig)
        .map_err(|_| anyhow::anyhow!("Signature verification failed"))?;
    let v: Value = serde_json::from_slice(body)?;
    let src: Source = serde_json::from_value(v["runtime"].clone())?;
    ensure!(
        v == manifest(&src, bindings)?,
        "SDK or host binding mismatch"
    );
    Ok((src, format!("{:x}", Sha256::digest(data))))
}
fn materialize(dir: &FilePath, src: &Source, data: &[u8]) -> Result<()> {
    fs::create_dir(dir.join("agents"))?;
    fs::create_dir(dir.join("variations"))?;
    write_new(
        &dir.join("project.json"),
        &serde_json::to_vec(&src.manifest)?,
    )?;
    for a in &src.agents {
        write_new(
            &dir.join(format!("agents/{}.json", a.id)),
            &serde_json::to_vec(a)?,
        )?;
    }
    for v in &src.variations {
        write_new(
            &dir.join(format!("variations/{}.json", v.id)),
            &serde_json::to_vec(v)?,
        )?;
    }
    write_new(&dir.join("release.owp"), data)
}
fn check(path: &FilePath) -> Result<()> {
    ensure!(
        fs::symlink_metadata(path)?.is_dir(),
        "Expected trusted directory"
    );
    Ok(())
}
pub fn command(args: &[String]) -> Result<Value> {
    let op = args[0].as_str();
    let arg =
        |n| -> Result<&FilePath> { args.get(n).map(FilePath::new).context("See project help") };
    if op == "keygen" {
        ensure!(args.len() == 2, "Usage: keygen NEW_DIRECTORY");
        let path = arg(1)?;
        fs::create_dir(path)?;
        let key = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new())
            .map_err(|_| anyhow::anyhow!("Cannot create key"))?;
        let pair =
            Ed25519KeyPair::from_pkcs8(key.as_ref()).map_err(|_| anyhow::anyhow!("Invalid key"))?;
        write_new(&path.join("signing.pk8"), key.as_ref())?;
        write_new(&path.join("verify.pub"), pair.public_key().as_ref())?;
        return Ok(json!({"created":true}));
    }
    let back = op == "rollback";
    ensure!(
        args.len() == if back || op == "verify" { 4 } else { 5 },
        "See project help"
    );
    let b: ProjectBindings = serde_json::from_slice(&read(arg(if back { 1 } else { 2 })?)?)?;
    if op == "pack" {
        let src = Source::read(arg(1)?)?;
        let body = serde_json::to_vec(&manifest(&src, &b)?)?;
        let key = Ed25519KeyPair::from_pkcs8(&read(arg(3)?)?)
            .map_err(|_| anyhow::anyhow!("Invalid signing key"))?;
        let data = [key.sign(&body).as_ref(), body.as_slice()].concat();
        ensure!(data.len() <= 8_000_000, "Bundle exceeds 8 MB");
        write_new(arg(4)?, &data)?;
        return Ok(
            json!({"sha256":format!("{:x}",Sha256::digest(data)),"project":src.manifest.id}),
        );
    }
    let pk = read(arg(if back { 2 } else { 3 })?)?;
    if op == "verify" {
        let (src, hash) = verify(&read(arg(1)?)?, &b, &pk)?;
        return Ok(json!({"verified":true,"sha256":hash,"project":src.manifest.id}));
    }
    let root = arg(if back { 3 } else { 4 })?;
    fs::create_dir_all(root)?;
    check(root)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(root.join(".activate.lock"))?;
    fs2::FileExt::try_lock_exclusive(&lock)?;
    let current = root.join("current.json");
    let prior: Value = if current.try_exists()? {
        serde_json::from_slice(&read(&current)?)?
    } else {
        json!({})
    };
    let releases = root.join("releases");
    fs::create_dir_all(&releases)?;
    check(&releases)?;
    let mut previous = None;
    for k in ["active", "previous"] {
        if let Some(s) = prior[k].as_str() {
            ensure!(
                s.len() == 64 && s.bytes().all(|x| x.is_ascii_hexdigit()),
                "Invalid pointer"
            );
            if k == "previous" {
                previous = Some(s)
            }
        }
    }
    let data = if back {
        let dir = releases.join(previous.context("No previous release")?);
        check(&dir)?;
        read(&dir.join("release.owp"))?
    } else {
        read(arg(1)?)?
    };
    let (src, hash) = verify(&data, &b, &pk)?;
    if back {
        ensure!(previous == Some(hash.as_str()), "Rollback digest mismatch");
    }
    if current.exists() {
        ensure!(
            prior["project"] == src.manifest.id,
            "Deployment root belongs to another project"
        )
    }
    let dest = releases.join(&hash);
    if !dest.try_exists()? {
        let stage = tempfile::tempdir_in(&releases)?;
        materialize(stage.path(), &src, &data)?;
        fs::rename(stage.path(), &dest)?;
    }
    check(&dest)?;
    ensure!(
        !dest.join("current.json").try_exists()?
            && read(&dest.join("release.owp"))? == data
            && serde_json::to_value(Source::read(&dest)?)? == serde_json::to_value(&src)?,
        "Staged files changed"
    );
    if prior["active"] == hash {
        return Ok(prior);
    }
    let next = json!({"active":hash,"previous":prior["active"],"project":src.manifest.id});
    let mut file = tempfile::NamedTempFile::new_in(root)?;
    file.write_all(&serde_json::to_vec(&next)?)?;
    file.as_file().sync_all()?;
    file.persist(current)?;
    #[cfg(unix)]
    fs::File::open(root)?.sync_all()?;
    Ok(next)
}
