"""Secrets must never touch the disk world-readable, even briefly (#143).

The write used to be: create the temp with `Path.write_text` (umask default, 0644 on a
normal box), then `chmod 0600`, then rename. The plaintext existed at 0644 for the length
of the write, which is readable by every other local process.
"""

import json
import os
import stat
import sys

import pytest

from coworker import secrets as secrets_mod
from coworker.secrets import SecretStore, write_private_text

posix_only = pytest.mark.skipif(
    sys.platform == "win32", reason="POSIX mode bits; Windows uses the icacls ACL path"
)


@posix_only
def test_written_secret_file_is_user_only(tmp_path):
    store = SecretStore(tmp_path / "secrets.json")
    store.put("openai", {"api_key": "sk-live-secret"})
    assert stat.S_IMODE((tmp_path / "secrets.json").stat().st_mode) == 0o600


@posix_only
def test_write_private_text_is_user_only(tmp_path):
    path = write_private_text(tmp_path / "token.txt", "sk-live-secret")
    assert stat.S_IMODE(path.stat().st_mode) == 0o600


@posix_only
def test_temp_file_is_never_group_or_world_readable_mid_write(tmp_path, monkeypatch):
    """The regression itself.

    Hooks `_restrict_to_user`, which both the old and the new writer call, and samples the
    temp's mode at that moment. Old order was write_text (umask default) -> chmod 0600 ->
    rename, so the plaintext was on disk at 0644 first and this observes it. New order
    creates the file 0600 and empty, so the same sample sees 0600.
    """
    observed = {}
    real = secrets_mod._restrict_to_user

    def spy(path, *, is_dir):
        if not is_dir and path.exists():
            observed[path.name] = stat.S_IMODE(path.stat().st_mode)
        return real(path, is_dir=is_dir)

    monkeypatch.setattr(secrets_mod, "_restrict_to_user", spy)
    SecretStore(tmp_path / "secrets.json").put("openai", {"api_key": "sk-live"})

    assert observed, "expected the writer to restrict a temp file"
    for name, mode in observed.items():
        assert mode & (stat.S_IRGRP | stat.S_IROTH) == 0, (
            f"{name} existed at {oct(mode)} while holding the plaintext"
        )


def test_no_temp_file_is_left_behind(tmp_path):
    store = SecretStore(tmp_path / "secrets.json")
    store.put("openai", {"api_key": "sk-live"})
    # The lock file beside it is permanent and empty; it is not a temporary file.
    leftovers = [p.name for p in tmp_path.iterdir() if p.name not in ("secrets.json", "secrets.json.lock")]
    assert leftovers == []
    assert (tmp_path / "secrets.json.lock").read_bytes() == b""


def test_content_round_trips(tmp_path):
    store = SecretStore(tmp_path / "secrets.json")
    store.put("openai", {"api_key": "sk-live"})
    store.put("anthropic", {"api_key": "sk-ant"})
    on_disk = json.loads((tmp_path / "secrets.json").read_text())
    assert on_disk["openai"]["api_key"] == "sk-live"
    assert on_disk["anthropic"]["api_key"] == "sk-ant"
    assert SecretStore(tmp_path / "secrets.json").get("openai")["api_key"] == "sk-live"


def test_a_failed_write_leaves_the_previous_file_intact(tmp_path, monkeypatch):
    path = tmp_path / "secrets.json"
    store = SecretStore(path)
    store.put("openai", {"api_key": "sk-original"})

    def boom(*a, **kw):
        raise OSError("disk full")

    monkeypatch.setattr(secrets_mod.os, "replace", boom)
    with pytest.raises(OSError):
        store.put("openai", {"api_key": "sk-replacement"})

    assert json.loads(path.read_text())["openai"]["api_key"] == "sk-original"
    assert sorted(p.name for p in tmp_path.iterdir()) == ["secrets.json", "secrets.json.lock"], "temp must be cleaned up"


def test_a_hostile_preexisting_temp_name_cannot_redirect_the_write(tmp_path):
    """The old fixed `<name>.tmp` was predictable; a symlink there redirected the write."""
    victim = tmp_path / "victim.txt"
    victim.write_text("do not clobber")
    decoy = tmp_path / "secrets.json.tmp"
    try:
        decoy.symlink_to(victim)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks unavailable")

    SecretStore(tmp_path / "secrets.json").put("openai", {"api_key": "sk-live"})
    assert victim.read_text() == "do not clobber"


@pytest.mark.parametrize("code", [5, 32])
def test_private_write_retries_windows_replace(tmp_path, monkeypatch, code):
    target = tmp_path / "settings.json"
    replace = os.replace
    calls = []

    def busy_once(src, dst):
        calls.append(src)
        if len(calls) == 1:
            exc = PermissionError("busy")
            exc.winerror = code
            raise exc
        replace(src, dst)

    monkeypatch.setattr(os, "replace", busy_once)
    write_private_text(target, "updated")
    assert target.read_text() == "updated"
    assert len(calls) == 2 and calls[0] == calls[1]


def test_private_write_does_not_retry_other_errors(tmp_path, monkeypatch):
    attempts = []

    def fail(src, dst):
        attempts.append(src)
        raise PermissionError("permanent")

    monkeypatch.setattr(os, "replace", fail)
    with pytest.raises(PermissionError, match="permanent"):
        write_private_text(tmp_path / "settings.json", "updated")
    assert len(attempts) == 1 and not attempts[0].exists()


def test_persistent_sharing_violation_keeps_previous_file(tmp_path, monkeypatch):
    target = tmp_path / "settings.json"
    target.write_text("previous")
    attempts = []
    delays = []

    def busy(src, dst):
        attempts.append(src)
        exc = PermissionError("still busy")
        exc.winerror = 32
        raise exc

    monkeypatch.setattr(os, "replace", busy)
    monkeypatch.setattr(secrets_mod.time, "sleep", delays.append)
    with pytest.raises(PermissionError, match="still busy"):
        write_private_text(target, "updated")
    assert target.read_text() == "previous"
    assert len(attempts) == 6 and not attempts[0].exists()
    assert len(delays) == 5 and sum(delays) < 2
