"""Version selection in the standalone OpenWorker installer."""

import os
import shutil
import subprocess
from pathlib import Path

import pytest


INSTALLER = Path(__file__).resolve().parents[1] / "packaging" / "install.sh"

# Stop at the first download or package selection. No installer is executed.
STUBS = r"""
uname() {
    case "$1" in -s) printf '%s\n' Linux ;; -m) printf '%s\n' x86_64 ;; esac
}
id() { printf '%s\n' 1000; }
mktemp() { printf '%s\n' unused; }
rm() { :; }
tar() { return 1; }
sha256sum() { return 1; }
curl() {
    for url do :; done
    printf '%s\n' "$url"
    exit 0
}
uv() {
    [ "$1:$2:$3" = tool:install:--upgrade ] || return 1
    printf '%s\n' "$4"
    exit 0
}
. "$1"
"""


def run_installer(route: str, version: str) -> str:
    shell = shutil.which("sh")
    if shell is None:
        pytest.skip("POSIX shell unavailable")
    env = {
        **os.environ,
        "OPENWORKER_INSTALL": route,
        "OPENWORKER_VERSION": version,
        "OPENWORKER_PACKAGE": "",
        "OPENWORKER_DOWNLOAD_URL": "",
    }
    result = subprocess.run(
        [shell, "-c", STUBS, "installer-test", INSTALLER.as_posix()],
        env=env,
        capture_output=True,
        encoding="utf-8",
        check=True,
        timeout=10,
    )
    return result.stdout.splitlines()[-1]


@pytest.mark.parametrize("version", ["v0.3.1", "0.3.1"])
def test_program_selects_the_same_release_with_or_without_v(version):
    assert run_installer("program", version) == (
        "https://github.com/andrewyng/openworker/releases/download/v0.3.1/"
        "openworker-0.3.1-linux-x86_64.tar.gz"
    )


@pytest.mark.parametrize("version", ["v0.3.1", "0.3.1"])
def test_python_selects_the_same_version_with_or_without_v(version):
    assert run_installer("python", version) == "openworker==0.3.1"


def test_empty_version_selects_the_latest_release():
    assert run_installer("program", "") == (
        "https://github.com/andrewyng/openworker/releases/latest/download/"
        "openworker-linux-x86_64.tar.gz"
    )
    assert run_installer("python", "") == "openworker"
