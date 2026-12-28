"""How the Windows sandbox setup is started with administrator rights (issue #1095).

These run on any system with PowerShell (`powershell.exe`, or `pwsh` as on CI's Ubuntu).
Nothing is elevated: a `Start-Process` function stands in for the UAC prompt and, like the
real one, joins its arguments with spaces and quotes none of them.
"""

from __future__ import annotations

import shutil
import subprocess

import pytest

from coworker.sandbox.providers import windows_setup

SHELL = shutil.which("powershell.exe") or shutil.which("pwsh")
pytestmark = pytest.mark.skipif(SHELL is None, reason="needs PowerShell")

# `-File "<path>"` is parsed as Windows parses a command line: only double quotes group.
FAKE_UAC = r"""
function Start-Process([string]$FilePath, [string]$Verb, [switch]$Wait, [switch]$PassThru, [string]$WindowStyle, [string[]]$ArgumentList) {
  if ($Verb -ne 'RunAs') { throw 'not elevated' }
  $line = $ArgumentList -join ' '
  $argv = @([regex]::Matches($line, '"([^"]*)"|(\S+)') | ForEach-Object { if ($_.Groups[1].Success) { $_.Groups[1].Value } else { $_.Value } })
  & 'SHELL' @argv | Out-Null
  return [pscustomobject]@{ ExitCode = $LASTEXITCODE }
}
"""
ECHO = r"""
param([string]$Root, [string]$Rule, [int]$Version, [string]$Legacy)
$ErrorActionPreference = "Stop"
Write-Output "ok [$Root] [$Rule] [$Version] [$Legacy]"
"""


@pytest.fixture
def uac(monkeypatch, tmp_path):
    """Run what `_powershell` starts for real, behind the fake prompt; the temporary folder
    has a space and a quote in its name, as a user's profile can."""
    folder = tmp_path / "Pat O'Neil"
    folder.mkdir()
    monkeypatch.setattr(windows_setup.tempfile, "tempdir", str(folder))
    real = subprocess.run

    def use(prompt: str = FAKE_UAC.replace("SHELL", SHELL or "")) -> None:
        def run(command, **kwargs):
            assert command[:3] == ["powershell.exe", "-NoProfile", "-Command"]
            return real([SHELL, "-NoProfile", "-Command", prompt + command[3]], **kwargs)

        monkeypatch.setattr(windows_setup.subprocess, "run", run)

    use()
    return use


def test_elevated_arguments_arrive_whole_and_the_output_comes_back(uac):
    arguments = ["-Root", r"C:\Program Data\it's $HOME", "-Rule", windows_setup.FIREWALL_RULE, "-Version", "2", "-Legacy", "a,b"]
    done = windows_setup._powershell(ECHO, arguments, elevate=True)
    assert done.returncode == 0, done.stderr
    assert done.stdout.strip() == rf"ok [C:\Program Data\it's $HOME] [{windows_setup.FIREWALL_RULE}] [2] [a,b]"


def test_an_error_in_the_elevated_script_is_reported(uac):
    script = 'param([string]$Root)\n$ErrorActionPreference = "Stop"\nWrite-Output "started"\nthrow "no filters for $Root"\n'
    done = windows_setup._powershell(script, ["-Root", "C:\\x"], elevate=True)
    assert done.returncode == 1
    assert "started" in done.stdout and "no filters for C:\\x" in done.stdout


def test_a_declined_prompt_is_a_failure(uac):
    uac("function Start-Process { Write-Error 'The operation was canceled by the user.' }\n")
    done = windows_setup._powershell(ECHO, ["-Root", "C:\\x"], elevate=True)
    assert done.returncode != 0 and done.stdout == "" and "canceled by the user" in done.stderr


@pytest.mark.parametrize("run, script, said", [("run_setup", "SETUP_SCRIPT", "ok S-1 S-2"), ("run_remove", "REMOVE_SCRIPT", "removed")])
def test_setup_and_remove_pass_only_parameters_their_scripts_declare(uac, monkeypatch, run, script, said):
    """The real argument lists against the real `param(...)` blocks; only the body, which
    changes the machine, is replaced."""
    from coworker.sandbox import winsec

    monkeypatch.setattr(winsec, "current_user_sid", lambda: "S-1-5-21-1", raising=False)
    monkeypatch.setattr(windows_setup, "is_elevated", lambda: False)
    text = getattr(windows_setup, script)
    head = text[: text.index("$ErrorActionPreference")]
    assert head.strip().startswith("param(")
    body = f'if ($args.Count) {{ throw "left over: $args" }}\nif ($Rule -ne "{windows_setup.FIREWALL_RULE}") {{ throw "rule: $Rule" }}\nWrite-Output "{said}"\n'
    monkeypatch.setattr(windows_setup, script, head + body)
    assert getattr(windows_setup, run)() == (True, said)
