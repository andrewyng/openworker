//! Offline copies only. The service and Observe databases must be from the same instant.
use super::*;
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::Path,
};
const INDEX: &str = "openworker-backup.json";

fn files(dir: &Path, base: &Path, out: &mut Vec<PathBuf>) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let relative = path.strip_prefix(base)?;
        if dir == base {
            let name = entry.file_name();
            let name = name.to_str().context("Invalid state filename")?;
            if !matches!(
                name,
                "sessions"
                    | "service.sqlite"
                    | "observe.sqlite"
                    | "observe.sqlite-wal"
                    | "service.sqlite-wal"
                    | "observe.sqlite-journal"
                    | "service.sqlite-journal"
            ) {
                continue;
            }
        }
        let kind = entry.file_type()?;
        ensure!(!kind.is_symlink(), "Refusing a symlink in server state");
        if kind.is_dir() {
            files(&path, base, out)?
        } else {
            ensure!(kind.is_file(), "Unexpected special file in state");
            if !path.to_string_lossy().ends_with("-shm") {
                out.push(relative.to_owned());
            }
        }
    }
    Ok(())
}

pub fn transfer(src: &Path, dst: &Path, restore: bool) -> Result<()> {
    let src = src.canonicalize().context("Missing source directory")?;
    let parent = dst.parent().context("Invalid destination")?;
    let parent = if parent.as_os_str().is_empty() {
        env::current_dir()?
    } else {
        parent.canonicalize()?
    };
    ensure!(
        !parent.starts_with(&src) && !dst.try_exists()?,
        "Use a new directory outside the source"
    );
    let _locks = if !restore {
        let mut locks = vec![];
        for name in ["server.lock", "observe.sqlite.observe.lock"] {
            let file = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(src.join(name))?;
            fs2::FileExt::try_lock_exclusive(&file).context("Stop the server before backing up")?;
            locks.push(file)
        }
        locks
    } else {
        vec![]
    };
    let temp = tempfile::Builder::new()
        .prefix(".ow-transfer-")
        .tempdir_in(parent)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o700))?;
    }
    // Even a read-only SQLite connection can create empty WAL sidecars.
    // Check the locked source before enumerating files and the restored copy
    // only after its checksums have been validated.
    if !restore {
        check_databases(&src)?;
    }
    let mut paths = vec![];
    files(&src, &src, &mut paths)?;
    let mut hashes = BTreeMap::new();
    for rel in paths {
        let dest = temp.path().join(&rel);
        fs::create_dir_all(dest.parent().context("Invalid destination")?)?;
        let mut input = fs::File::open(src.join(&rel))?;
        let mut output = fs::File::create_new(&dest)?;
        let mut sha = Sha256::new();
        let mut bytes = [0u8; 65536];
        loop {
            let n = input.read(&mut bytes)?;
            if n == 0 {
                break;
            }
            sha.update(&bytes[..n]);
            output.write_all(&bytes[..n])?;
        }
        output.sync_all()?;
        hashes.insert(
            rel.to_str().context("Invalid backup filename")?.to_owned(),
            format!("{:x}", sha.finalize()),
        );
    }
    let manifest = json!({"format":1,"files":hashes});
    if restore {
        let expected: Value = serde_json::from_slice(&fs::read(src.join(INDEX))?)?;
        ensure!(expected == manifest, "Backup checksum mismatch");
        // Do not start a recurring model job automatically from a historical copy.
        let db = Connection::open_with_flags(
            temp.path().join("observe.sqlite"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        db.execute_batch("PRAGMA trusted_schema=OFF;")?;
        if db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schedules'")?
            .exists([])?
        {
            db.execute(
                "UPDATE schedules SET status='paused' WHERE status='active'",
                [],
            )?;
        }
    } else {
        let mut out = fs::File::create_new(temp.path().join(INDEX))?;
        out.write_all(&serde_json::to_vec_pretty(&manifest)?)?;
        out.sync_all()?;
    }
    if restore {
        check_databases(temp.path())?;
    }
    ensure!(!dst.try_exists()?, "Destination already exists");
    fs::rename(temp.path(), dst)?;
    println!(
        "{} complete. {} state files verified.",
        if restore { "Restore" } else { "Backup" },
        hashes.len()
    );
    Ok(())
}

fn check_databases(dir: &Path) -> Result<()> {
    for name in ["service.sqlite", "observe.sqlite"] {
        let conn = Connection::open_with_flags(
            dir.join(name),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        conn.execute_batch("PRAGMA trusted_schema=OFF;")?;
        let ok: String = conn.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
        ensure!(ok == "ok", "Invalid database in backup");
    }
    Ok(())
}
