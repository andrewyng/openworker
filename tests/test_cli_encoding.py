"""The CLI must not crash when its output stream cannot spell a character.

Seen on Korean Windows: piping `openworker run --help` (cp949 code page) died with
UnicodeEncodeError on the em dash in the help text. PYTHONIOENCODING forces the same
narrow stream on any OS, so CI catches a regression too.
"""

from __future__ import annotations

import os
import subprocess
import sys

import pytest


@pytest.mark.parametrize("encoding", ["cp949", "ascii"])
@pytest.mark.parametrize("argv", [["--help"], ["run", "--help"]])
def test_help_survives_a_narrow_output_encoding(argv, encoding, tmp_path):
    env = {**os.environ, "PYTHONIOENCODING": encoding, "COWORKER_STATE_DIR": str(tmp_path)}
    env.pop("PYTHONUTF8", None)
    proc = subprocess.run(
        [sys.executable, "-m", "coworker.cli", *argv],
        capture_output=True,
        env=env,
        timeout=120,
    )
    assert proc.returncode == 0, proc.stderr.decode(encoding, "replace")
    assert b"usage:" in proc.stdout
