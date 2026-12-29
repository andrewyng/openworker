"""Read-only git context tools: `git_log`, `git_blame`, `git_show`.

aisuite's git toolkit gives `git_status`/`git_diff`; these add history — log (how a file
came to be), blame (who last touched each line), show (what a commit changed) — so the
agent can understand how code evolved before changing it. Read-only; no commit/push here
(the prompt forbids those without explicit ask, and they'd go through run_shell anyway).
"""

from __future__ import annotations

from typing import Any, Optional

import aisuite as ai

from ..sandbox.runner import tools_git as _impl

_LOG_SCHEMA = {
    "type": "function",
    "function": {
        "name": "git_log",
        "description": (
            "Recent git commit history (hash, author, date, subject). Optionally scope to a path. "
            "Use it to understand how code evolved before editing. Read-only."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Optional file/dir to scope history to.",
                },
                "max_count": {
                    "type": "integer",
                    "description": "How many commits (default 20, max 200).",
                },
            },
        },
    },
}

_BLAME_SCHEMA = {
    "type": "function",
    "function": {
        "name": "git_blame",
        "description": (
            "Who last touched each line of a file (hash, author, date, content per line). "
            "Optionally scope to a line range. Use it to find the commit and author behind "
            "a specific line before changing it. Read-only."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "File to blame (required).",
                },
                "start_line": {
                    "type": "integer",
                    "description": "First line of the range (1-based).",
                },
                "end_line": {
                    "type": "integer",
                    "description": "Last line of the range (inclusive).",
                },
            },
            "required": ["path"],
        },
    },
}

_SHOW_SCHEMA = {
    "type": "function",
    "function": {
        "name": "git_show",
        "description": (
            "A commit's message, diffstat, and patch (default HEAD). Optionally limit the "
            "patch to one path. Use it to see exactly what a commit from git_log/git_blame "
            "changed. Read-only."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "ref": {
                    "type": "string",
                    "description": "Commit ref (hash, branch, HEAD~2, …). Default HEAD.",
                },
                "path": {
                    "type": "string",
                    "description": "Optional file/dir to limit the patch to.",
                },
            },
        },
    },
}


def git_tools(workspace: str) -> list:
    def git_log(path: Optional[str] = None, max_count: int = 20) -> dict[str, Any]:
        return _impl.git_log(workspace, path, max_count)

    def git_blame(
        path: str,
        start_line: Optional[int] = None,
        end_line: Optional[int] = None,
    ) -> dict[str, Any]:
        return _impl.git_blame(workspace, path, start_line, end_line)

    def git_show(ref: str = "HEAD", path: Optional[str] = None) -> dict[str, Any]:
        return _impl.git_show(workspace, ref, path)

    for fn, schema in (
        (git_log, _LOG_SCHEMA),
        (git_blame, _BLAME_SCHEMA),
        (git_show, _SHOW_SCHEMA),
    ):
        name = schema["function"]["name"]
        fn.__name__ = name
        fn.__doc__ = schema["function"]["description"]
        fn.__aisuite_tool_metadata__ = ai.ToolMetadata(
            name=name,
            category="git",
            risk_level="low",
            capabilities=["git"],
            requires_approval=False,
        )
        fn.__coworker_schema__ = schema
    return [git_log, git_blame, git_show]
