"""The logic of the `git_log`, `git_blame` and `git_show` tools. Standard library only (it also
runs inside a sandbox)."""

from __future__ import annotations

import re
import subprocess
from datetime import date
from pathlib import Path
from typing import Any, Optional

_SEP = "\x1f"

# Blame/show output is bounded so a huge file or mega-commit can't flood the context.
_BLAME_MAX_LINES = 300
_SHOW_MAX_CHARS = 8000

# Refs are user/model input on a subprocess argv: a leading "-" would be parsed as an
# option (`git show --output=…` writes files), so refs must look like refs. Paths are
# always passed after `--` and need no such guard.
_REF_RE = re.compile(r"^[\w.@{}^~/-]+$")


def _bad_ref(ref: str) -> bool:
    return not ref or ref.startswith("-") or not _REF_RE.match(ref)


def _run_git(workspace: str, args: list[str]) -> tuple[Optional[str], Optional[str]]:
    """Run a git subcommand; returns (stdout, None) or (None, error-string)."""
    root = str(Path(workspace).resolve())
    try:
        out = subprocess.run(
            ["git", "-C", root, *args], capture_output=True, text=True, timeout=15
        )
    except Exception as exc:
        return None, f"git {args[0]} failed: {exc}"
    if out.returncode != 0:
        return None, (out.stderr or f"git {args[0]} failed").strip()[:300]
    return out.stdout, None


def git_log(workspace: str, path: Optional[str] = None, max_count: int = 20) -> dict[str, Any]:
    n = max_count if isinstance(max_count, int) and max_count > 0 else 20
    n = min(n, 200)
    args = [
        "log",
        f"-n{n}",
        f"--pretty=format:%h{_SEP}%an{_SEP}%ad{_SEP}%s",
        "--date=short",
    ]
    if path:
        args += ["--", path]
    out, err = _run_git(workspace, args)
    if err:
        return {"error": err}
    commits = []
    for line in out.splitlines():
        parts = line.split(_SEP)
        if len(parts) == 4:
            commits.append(
                {
                    "hash": parts[0],
                    "author": parts[1],
                    "date": parts[2],
                    "subject": parts[3],
                }
            )
    return {"count": len(commits), "commits": commits}


def git_blame(
    workspace: str,
    path: str,
    start_line: Optional[int] = None,
    end_line: Optional[int] = None,
) -> dict[str, Any]:
    if not path or not isinstance(path, str):
        return {"error": "path is required"}
    args = ["blame", "--line-porcelain"]
    if start_line is not None or end_line is not None:
        s = start_line if isinstance(start_line, int) and start_line > 0 else 1
        e = end_line if isinstance(end_line, int) and end_line >= s else s
        args += ["-L", f"{s},{e}"]
    args += ["--", path]
    out, err = _run_git(workspace, args)
    if err:
        return {"error": err}
    lines: list[dict[str, Any]] = []
    cur: dict[str, Any] = {}
    for raw in out.splitlines():
        if raw.startswith("\t"):
            cur["content"] = raw[1:][:300]
            lines.append(cur)
            cur = {}
        elif "hash" not in cur and re.match(r"^[0-9a-f]{7,40} \d+ \d+", raw):
            head = raw.split()
            cur = {"line": int(head[2]), "hash": head[0][:8]}
        elif raw.startswith("author "):
            cur["author"] = raw[len("author ") :]
        elif raw.startswith("author-time "):
            cur["date"] = date.fromtimestamp(int(raw.split()[1])).isoformat()
    result: dict[str, Any] = {"path": path, "count": len(lines)}
    if len(lines) > _BLAME_MAX_LINES:
        lines = lines[:_BLAME_MAX_LINES]
        result["note"] = (
            f"showing first {_BLAME_MAX_LINES} lines; "
            "pass start_line/end_line to scope the rest"
        )
    result["lines"] = lines
    return result


def git_show(workspace: str, ref: str = "HEAD", path: Optional[str] = None) -> dict[str, Any]:
    ref = str(ref or "HEAD").strip()
    if _bad_ref(ref):
        return {"error": f"invalid ref: {ref!r}"}
    args = ["show", ref, "--date=short", "--stat", "--patch"]
    if path:
        args += ["--", path]
    out, err = _run_git(workspace, args)
    if err:
        return {"error": err}
    result: dict[str, Any] = {"ref": ref}
    if len(out) > _SHOW_MAX_CHARS:
        out = out[:_SHOW_MAX_CHARS]
        result["note"] = (
            f"output truncated to {_SHOW_MAX_CHARS} chars; "
            "pass `path` to limit the patch to one file"
        )
    result["output"] = out
    return result
