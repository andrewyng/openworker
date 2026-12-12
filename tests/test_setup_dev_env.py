"""packaging/setup_dev_env.sh drives whichever venv layout Python produced: bin/ on POSIX,
Scripts/ for a Windows Python under Git Bash (#9). The real script runs against a fake
interpreter that records its calls, on a PATH holding nothing but the fake and the
few tools the script shells out to."""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
BASH = shutil.which("bash")

pytestmark = pytest.mark.skipif(BASH is None, reason="needs bash")

_FAKE_PYTHON = """#!{bash}
echo "$0 $*" >> "$SETUP_LOG"
case "$1" in
  -c) echo 3.13.0 ;;
  -m) if [ "$2" = venv ]; then mkdir -p "$3/$VENV_LAYOUT" && cp "$0" "$3/$VENV_LAYOUT/python"; fi ;;
esac
"""


def _run(tmp_path: Path, *, layout: str, interpreter: str) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    root = tmp_path / "repo"
    (root / "packaging").mkdir(parents=True)
    shutil.copy(REPO / "packaging" / "setup_dev_env.sh", root / "packaging" / "setup_dev_env.sh")

    path_dir = tmp_path / "path"
    path_dir.mkdir()
    for tool in ("dirname", "mkdir", "cp"):
        found = shutil.which(tool)
        assert found, tool
        (path_dir / tool).symlink_to(found)
    fake = path_dir / interpreter
    fake.write_text(_FAKE_PYTHON.format(bash=BASH), encoding="utf-8")
    fake.chmod(0o755)

    log = tmp_path / "calls.log"
    proc = subprocess.run(
        [BASH, str(root / "packaging" / "setup_dev_env.sh")],
        env={"PATH": str(path_dir), "SETUP_LOG": str(log), "VENV_LAYOUT": layout},
        capture_output=True,
        text=True,
        timeout=30,
    )
    calls = log.read_text(encoding="utf-8").splitlines() if log.exists() else []
    return proc, calls


@pytest.mark.parametrize("layout", ["bin", "Scripts"])
def test_installs_through_the_layout_the_venv_was_created_with(tmp_path: Path, layout: str) -> None:
    proc, calls = _run(tmp_path, layout=layout, interpreter="python3")

    assert proc.returncode == 0, proc.stderr
    venv_python = str(tmp_path / "repo" / ".venv" / layout / "python")
    assert calls[2:] == [
        f"{venv_python} -m pip install --quiet --upgrade pip",
        f"{venv_python} -m pip install --quiet -e {tmp_path / 'repo'}[messaging,dev,bedrock]",
        f"{venv_python} -c import aisuite, coworker",
    ]
    assert f"server: {venv_python} -m coworker.server.run" in proc.stdout


def test_falls_back_to_bare_python_when_no_python3_is_on_path(tmp_path: Path) -> None:
    proc, calls = _run(tmp_path, layout="Scripts", interpreter="python")

    assert proc.returncode == 0, proc.stderr
    assert os.path.basename(calls[0].split()[0]) == "python"
    assert "Using " in proc.stdout
