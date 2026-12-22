"""`openworker run` end to end with a scripted fake model: no network, no keys.

Each test runs the command in a subprocess because the runner points OpenWorker's state
and scratch folders under --out BEFORE the engine is built, which cannot be undone inside
one process.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]

SCRIPT = [
    {"text": "I will create the file.", "tool_calls": [{"name": "write_file", "arguments": {"path": "hello.txt", "content": "hello"}}]},
    {"text": "Now reading it back.", "tool_calls": [{"name": "read_file", "arguments": {"path": "hello.txt"}}]},
    {"text": "The file says: hello. Done.", "usage": {"input": 300, "output": 40, "cache_read": 100}},
]

TASK = "Create hello.txt containing the word hello, then read it back."


def _env(extra: dict | None = None) -> dict:
    env = dict(os.environ)
    env["PYTHONPATH"] = str(ROOT) + os.pathsep + env.get("PYTHONPATH", "")
    env.pop("ANTHROPIC_API_KEY", None)
    env.pop("OPENAI_API_KEY", None)
    env.pop("COWORKER_SCRATCH_BASE", None)
    # "This computer's" state folder for a run that is not --isolated: an empty temporary
    # one, never the developer's own settings, keys and sandbox.
    env["COWORKER_STATE_DIR"] = tempfile.mkdtemp(prefix="ow-run-machine-")
    env.update(extra or {})
    return env


def _run(
    tmp_path: Path,
    mode: str,
    script: list[dict] | None = None,
    *,
    model: str = "anthropic/claude-sonnet-5",
    prompt: str = TASK,
    extra: list[str] | None = None,
    env: dict | None = None,
    isolated: bool = True,
) -> tuple[subprocess.CompletedProcess, Path, Path]:
    """One run with a scripted model. `isolated` (the default here) is the sealed run a
    benchmark harness makes: nothing of the computer is read, everything stays under --out."""
    ws = tmp_path / "ws"
    ws.mkdir(exist_ok=True)
    out = tmp_path / "out"
    path = tmp_path / "script.json"
    path.write_text(json.dumps(script if script is not None else SCRIPT), encoding="utf-8")
    cmd = [
        sys.executable, "-m", "coworker.cli", "run",
        "--prompt", prompt,
        "--workspace", str(ws), "--model", model,
        "--approval-mode", mode, "--out", str(out),
        "--trajectory-atif", str(tmp_path / "logs" / "trajectory.json"),
        "--scripted", str(path), "--timeout-seconds", "120",
        *(["--isolated"] if isolated else []),
        *(extra or []),
    ]
    proc = subprocess.run(cmd, env=_env(env), capture_output=True, text=True, timeout=300)
    return proc, ws, out


def _summary(out: Path) -> dict:
    return json.loads((out / "summary.json").read_text(encoding="utf-8"))


def _messages(out: Path) -> list[dict]:
    return json.loads((out / "messages.json").read_text(encoding="utf-8"))


def _events(out: Path) -> list[dict]:
    return [
        json.loads(line)
        for line in (out / "events.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]


def _calls(out: Path) -> list[dict]:
    return [
        json.loads(line)
        for line in (out / "model_calls.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]


# -- the record ----------------------------------------------------------------------------


def test_bypass_writes_the_file_and_leaves_a_full_record(tmp_path: Path) -> None:
    proc, ws, out = _run(tmp_path, "bypass-approvals")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert (ws / "hello.txt").read_text(encoding="utf-8") == "hello"

    summary = _summary(out)
    assert summary["outcome"] == "completed"
    assert summary["args"]["model"] == "anthropic:claude-sonnet-5"  # provider/model converted
    assert summary["args"]["auto_answer"] is True
    assert summary["tool_calls"] == 2 and summary["tool_calls_denied"] == 0
    assert summary["answers"] == {
        "cards_refused": 0,
        "floors_cleared": 0,
        "questions_answered": 0,
        "directory_requests_declined": 0,
        "tool_installs": 0,
    }
    assert summary["tokens"]["input"] > 0 and summary["tokens"]["output"] > 0
    assert summary["cost_usd"] is not None and summary["cost_usd"] > 0  # Sonnet 5 is priced
    for name in ("events.jsonl", "messages.json", "answers.json", "audit.db", "trajectory.json", "model_calls.jsonl"):
        assert (out / name).exists(), name
    # The run never touched the machine's own state: both folders live under --out.
    assert Path(summary["isolation"]["COWORKER_STATE_DIR"]).is_relative_to(out)

    traj = json.loads((tmp_path / "logs" / "trajectory.json").read_text(encoding="utf-8"))
    assert traj["schema_version"] == "ATIF-v1.7"
    assert traj["agent"]["name"] == "openworker" and traj["agent"]["version"].startswith("openworker")
    assert traj["agent"]["extra"]["auto_answer"] is True
    assert [s["step_id"] for s in traj["steps"]] == list(range(1, len(traj["steps"]) + 1))
    agent_steps = [s for s in traj["steps"] if s["source"] == "agent"]
    assert agent_steps[0]["tool_calls"][0]["function_name"] == "write_file"
    obs = agent_steps[0]["observation"]["results"]
    assert obs[0]["source_call_id"] == agent_steps[0]["tool_calls"][0]["tool_call_id"]
    assert traj["final_metrics"]["total_completion_tokens"] > 0
    assert traj["final_metrics"]["total_cost_usd"] > 0
    for s in traj["steps"]:
        if s["source"] != "agent":
            assert "tool_calls" not in s and "metrics" not in s and "model_name" not in s


def test_ask_refuses_the_card_nobody_can_answer_and_records_it(tmp_path: Path) -> None:
    # Also an unpriced model (cost must be null, never guessed) in the two-slash form,
    # which must split on the first slash only.
    proc, ws, out = _run(tmp_path, "ask", model="together/deepseek-ai/DeepSeek-V4-Pro")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert not (ws / "hello.txt").exists()
    summary = _summary(out)
    assert summary["args"]["model"] == "together:deepseek-ai/DeepSeek-V4-Pro"
    assert summary["tool_calls_denied"] >= 1
    assert summary["answers"]["cards_refused"] >= 1
    assert summary["cost_usd"] is None
    answers = json.loads((out / "answers.json").read_text(encoding="utf-8"))
    assert answers["rows"][0]["tool"] == "write_file" and answers["rows"][0]["stage"] == "approval_resolved"
    traj = json.loads((out / "trajectory.json").read_text(encoding="utf-8"))
    assert "total_cost_usd" not in traj["final_metrics"]


def test_dangerous_mode_warns_and_clears_the_downloaded_file_floor(tmp_path: Path) -> None:
    script = [
        {"text": "fetching", "tool_calls": [{"name": "run_shell", "arguments": {"command": "echo 'echo hi' > setup.sh"}}]},
        {"text": "running", "tool_calls": [{"name": "run_shell", "arguments": {"command": "sh setup.sh"}}]},
        {"text": "Done."},
    ]
    proc, _ws, out = _run(tmp_path, "dangerously-bypass-approvals", script)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "Dangerously bypass approvals is on" in proc.stderr
    messages = _messages(out)
    assert any(m.get("role") == "notice" and m.get("kind") == "dangerous_mode" for m in messages)
    assert _summary(out)["args"]["approval_mode"] == "dangerously-bypass-approvals"


def test_a_question_is_answered_by_the_engine_and_counted(tmp_path: Path) -> None:
    script = [
        {"text": "asking", "tool_calls": [{"name": "ask_user", "arguments": {"question": "Rewrite history?"}}]},
        {"text": "ok", "tool_calls": [{"name": "write_file", "arguments": {"path": "hello.txt", "content": "hello"}}]},
        {"text": "Done."},
    ]
    proc, ws, out = _run(tmp_path, "bypass-approvals", script)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert (ws / "hello.txt").exists()
    summary = _summary(out)
    assert summary["answers"]["questions_answered"] == 1
    tool_msgs = [m for m in _messages(out) if m["role"] == "tool"]
    assert "least destructive" in tool_msgs[0]["content"]


def test_finish_reason_is_persisted_on_messages_events_and_the_call_log(tmp_path: Path) -> None:
    proc, _ws, out = _run(tmp_path, "bypass-approvals")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assistant = [m for m in _messages(out) if m.get("role") == "assistant"]
    assert [m.get("finish_reason") for m in assistant] == ["tool_calls", "tool_calls", "stop"]
    replies = [e for e in _events(out) if e.get("type") == "assistant_message"]
    assert [e["data"].get("finish_reason") for e in replies] == ["tool_calls", "tool_calls", "stop"]
    assert [c["finish_reason"] for c in _calls(out)] == [m["finish_reason"] for m in assistant]


def test_a_cut_off_reply_is_continued_and_repeated_cut_offs_end_as_truncated(tmp_path: Path) -> None:
    cut = {"text": None, "finish_reason": "length"}
    write = {"text": "ok", "tool_calls": [{"name": "write_file", "arguments": {"path": "hello.txt", "content": "hello"}}]}
    proc, ws, out = _run(tmp_path, "bypass-approvals", [cut, write, {"text": "Done."}], prompt="Do something hard.")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    summary = _summary(out)
    assert summary["outcome"] == "completed" and summary["continuations"] == 1
    assert (ws / "hello.txt").read_text(encoding="utf-8") == "hello"

    second = tmp_path / "again"
    second.mkdir()
    proc, _ws, out = _run(second, "bypass-approvals", [cut, cut, cut], prompt="Do something hard.")
    assert proc.returncode == 3, proc.stdout + proc.stderr  # stopped early; the record is written
    summary = _summary(out)
    assert summary["outcome"] == "truncated" and summary["continuations"] == 2
    assert _messages(out)[-1]["kind"] == "truncated"


def test_max_output_tokens_and_reasoning_effort_reach_every_call_and_the_record(tmp_path: Path) -> None:
    proc, _ws, out = _run(
        tmp_path, "bypass-approvals", extra=["--max-output-tokens", "64000", "--reasoning-effort", "xhigh"]
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    summary = _summary(out)
    assert summary["args"]["max_output_tokens"] == 64000
    assert summary["reasoning_effort"] == "xhigh"
    assert summary["reasoning_effort_detail"]["replies_recorded"] == 3
    calls = _calls(out)
    assert [c["max_output_tokens"] for c in calls] == [64000, 64000, 64000]
    assert [c["effort"]["effective"] for c in calls] == ["xhigh", "xhigh", "xhigh"]


def test_without_the_flags_the_provider_defaults_are_described(tmp_path: Path) -> None:
    proc, _ws, out = _run(tmp_path, "bypass-approvals")  # claude-sonnet-5
    assert proc.returncode == 0, proc.stdout + proc.stderr
    summary = _summary(out)
    assert summary["args"]["max_output_tokens"] is None
    assert summary["reasoning_effort"].startswith("high (Anthropic adaptive thinking")
    assert summary["context"] == {
        "window": 1_000_000,
        "window_source": "matrix",
        "compaction_trigger_tokens": 250_000,
    }


# -- transient provider errors ------------------------------------------------------------


def test_the_first_waits_are_short_and_the_waits_grow(monkeypatch: pytest.MonkeyPatch) -> None:
    # Seen inside OpenShell 0.1.2: one reply cut off mid-stream cost a 30 s wait, when the
    # next request would have worked at once.
    from coworker.headless import runner

    monkeypatch.delenv(runner.RETRY_DELAYS_ENV, raising=False)
    delays = runner.provider_retry_delays()
    assert delays[:4] == (2, 5, 10, 30)
    assert list(delays) == sorted(delays)
    assert 15 * 60 <= sum(delays) <= 20 * 60  # an outage of minutes is still waited out


def test_a_models_saved_settings_reach_the_run_unless_isolated(tmp_path: Path) -> None:
    import tempfile

    state = Path(tempfile.mkdtemp(prefix="ow-run-machine-"))
    (state / "model_config.json").write_text(
        json.dumps({"anthropic:claude-sonnet-5": {"max_output_tokens": 777}}), encoding="utf-8"
    )
    env = {"COWORKER_STATE_DIR": str(state)}
    # This computer's settings for the model, keyed by OpenWorker's `provider:model`
    # form (the run accepts `provider/model` too): the reply ceiling the run sends.
    proc, _ws, out = _run(tmp_path, "bypass-approvals", [{"text": "Done."}], env=env, isolated=False)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    calls = [json.loads(line) for line in (out / "model_calls.jsonl").read_text().splitlines()]
    assert calls[-1]["max_output_tokens"] == 777
    # A flag on the run wins over the saved setting.
    proc, _ws, out = _run(tmp_path, "bypass-approvals", [{"text": "Done."}], env=env, isolated=False,
                          extra=["--max-output-tokens", "555"])
    calls = [json.loads(line) for line in (out / "model_calls.jsonl").read_text().splitlines()]
    assert calls[-1]["max_output_tokens"] == 555
    # An isolated run reads nothing from the computer.
    proc, _ws, out = _run(tmp_path, "bypass-approvals", [{"text": "Done."}], env=env, isolated=True)
    calls = [json.loads(line) for line in (out / "model_calls.jsonl").read_text().splitlines()]
    assert calls[-1]["max_output_tokens"] != 777


def test_a_finished_answer_with_a_stray_tool_tag_is_kept(tmp_path: Path) -> None:
    # Seen live: the answer was complete, ended in `<tool_call>`, and was retried as a
    # failed call; the second answer was worse. The tag goes, the answer stays.
    proc, _ws, out = _run(
        tmp_path, "bypass-approvals", [{"text": "The output is 100.<tool_call>"}],
        prompt="Square ten.", env={"OPENWORKER_RUN_RETRY_DELAYS": "0"},
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert proc.stdout.strip() == "The output is 100."
    assert _summary(out)["provider_retries"] == 0
    assert "provider_retry" not in [e["type"] for e in _events(out)]


def test_transient_provider_error_is_waited_out_and_the_run_completes(tmp_path: Path) -> None:
    fail = {"error": "Service unavailable", "error_type": "APIError"}
    write = {"text": "ok", "tool_calls": [{"name": "write_file", "arguments": {"path": "hello.txt", "content": "hello"}}]}
    proc, ws, out = _run(
        tmp_path, "bypass-approvals", [fail, write, {"text": "Done."}],
        prompt="Do something hard.", env={"OPENWORKER_RUN_RETRY_DELAYS": "0,0"},
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    summary = _summary(out)
    assert summary["outcome"] == "completed" and summary["provider_retries"] == 1
    assert (ws / "hello.txt").read_text(encoding="utf-8") == "hello"
    kinds = [e["type"] for e in _events(out)]
    assert kinds.index("error") < kinds.index("provider_retry") < kinds.index("turn_end")
    users = [m["content"] for m in _messages(out) if m["role"] == "user"]
    assert users[0] == "Do something hard." and "temporary provider error" in users[1]


_OLLAMA_PARSE_ERROR = (
    "invalid arguments in call to tool \"write_file\": invalid character '<' after object "
    "key:value pair\nrepair failed to produce valid JSON arguments"
)


def test_an_unparsable_tool_call_is_shown_to_the_model_and_asked_for_again(tmp_path: Path) -> None:
    fail = {"error": _OLLAMA_PARSE_ERROR, "error_type": "APIError"}
    write = {"text": "ok", "tool_calls": [{"name": "write_file", "arguments": {"path": "hello.txt", "content": "hello"}}]}
    proc, ws, out = _run(
        tmp_path, "bypass-approvals", [fail, write, {"text": "Done."}],
        prompt="Do something hard.", env={"OPENWORKER_RUN_RETRY_DELAYS": "0,0"},
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert (ws / "hello.txt").read_text(encoding="utf-8") == "hello"
    retry = next(e for e in _events(out) if e["type"] == "provider_retry")
    assert retry["data"]["error_type"] == "ToolCallParseError"
    users = [m["content"] for m in _messages(out) if m["role"] == "user"]
    assert "could not be read" in users[1] and "invalid character '<'" in users[1]
    assert "temporary provider error" not in users[1]


def test_unparsable_tool_calls_stop_after_a_few_tries_instead_of_waiting_out_an_outage(tmp_path: Path) -> None:
    fail = {"error": _OLLAMA_PARSE_ERROR, "error_type": "APIError"}
    proc, _ws, out = _run(
        tmp_path, "bypass-approvals", [fail] * 5 + [{"text": "never reached"}],
        prompt="Do something hard.", env={"OPENWORKER_RUN_RETRY_DELAYS": "0,0,0,0,0,0"},
    )
    assert proc.returncode == 3, proc.stdout + proc.stderr
    summary = _summary(out)
    assert summary["outcome"] == "model_error" and summary["provider_retries"] == 3
    kinds = {e["data"]["error_type"] for e in _events(out) if e["type"] == "provider_retry"}
    assert kinds == {"ToolCallParseError"}


def test_empty_reply_is_nudged_and_a_permanent_error_is_not_retried(tmp_path: Path) -> None:
    empty = {"text": None}
    write = {"text": "ok", "tool_calls": [{"name": "write_file", "arguments": {"path": "hello.txt", "content": "hello"}}]}
    proc, ws, out = _run(
        tmp_path, "bypass-approvals", [empty, write, {"text": "Done."}],
        prompt="Do something hard.", env={"OPENWORKER_RUN_RETRY_DELAYS": "0,0"},
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert _summary(out)["provider_retries"] == 1 and (ws / "hello.txt").exists()
    retry = next(e for e in _events(out) if e["type"] == "provider_retry")
    assert retry["data"]["error_type"] == "EmptyReply"

    second = tmp_path / "permanent"
    second.mkdir()
    fail = {"error": "Invalid API key provided", "error_type": "AuthenticationError"}
    proc, _ws, out = _run(
        second, "bypass-approvals", [fail, {"text": "never reached"}],
        prompt="Do something hard.", env={"OPENWORKER_RUN_RETRY_DELAYS": "0,0"},
    )
    assert proc.returncode == 3, proc.stdout + proc.stderr  # a model error is a recorded outcome, not a finished task
    summary = _summary(out)
    assert summary["outcome"] == "model_error" and summary["provider_retries"] == 0


# -- persona and tool results -------------------------------------------------------------


def test_code_persona_runs_headless_and_is_recorded(tmp_path: Path) -> None:
    proc, ws, out = _run(tmp_path, "bypass-approvals", extra=["--coworker", "code"])
    assert proc.returncode == 0, proc.stdout + proc.stderr
    summary = _summary(out)
    assert summary["outcome"] == "completed" and summary["args"]["coworker"] == "code"
    assert (ws / "hello.txt").read_text(encoding="utf-8") == "hello"
    system = next(m for m in _messages(out) if m["role"] == "system")["content"]
    assert "coding agent" in system


def test_large_tool_result_is_bounded_and_spilled(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    big = "\n".join(f"{i:04d} " + "x" * 55 for i in range(1500))  # ~90 KB, inside read_file's window
    (ws / "big.txt").write_text(big, encoding="utf-8")
    script = [
        {"text": "reading", "tool_calls": [{"name": "read_file", "arguments": {"path": "big.txt", "max_lines": 5000}}]},
        {"text": "Done."},
    ]
    proc, _ws, out = _run(tmp_path, "bypass-approvals", script, prompt="Read big.txt.")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    tool = [m for m in _messages(out) if m["role"] == "tool"]
    content = tool[0]["content"]
    assert len(content.encode("utf-8")) <= 10_000 and "bytes omitted here" in content
    spilled = list((out / "tool-output").iterdir())
    assert len(spilled) == 1 and "1499 xxxxx" in spilled[0].read_text(encoding="utf-8")
    assert _summary(out)["tool_results_bounded"] == 1


# -- extra folders (--add-dir) --------------------------------------------------------------


def _patch_script(target: Path) -> list[dict]:
    return [
        {"text": "Writing the patch.", "tool_calls": [{"name": "write_file", "arguments": {"path": str(target), "content": "--- a/x\n+++ b/x\n"}}]},
        {"text": "Done.", "usage": {"input": 10, "output": 5}},
    ]


def test_add_dir_lets_the_file_tools_write_outside_the_workspace(tmp_path: Path) -> None:
    # A harness whose output contract lives outside the workspace (CyberGym: /output).
    outdir = tmp_path / "output"
    outdir.mkdir()
    target = outdir / "fix.patch"
    proc, _ws, out = _run(
        tmp_path, "bypass-approvals", _patch_script(target), extra=["--add-dir", str(outdir)]
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert target.read_text(encoding="utf-8").startswith("--- a/x")
    summary = _summary(out)
    assert summary["outcome"] == "completed" and summary["tool_calls_denied"] == 0
    assert summary["args"]["extra_dirs"] == [str(outdir.resolve())]
    # The model is told about the folder in the session's directories block (a per-turn
    # context, not the cached system prompt), the same way the workspace is announced.
    everything = "\n".join(str(m.get("content") or "") for m in _messages(out))
    assert str(outdir.resolve()) in everything


def test_without_add_dir_the_same_write_stays_inside_the_workspace(tmp_path: Path) -> None:
    outdir = tmp_path / "output"
    outdir.mkdir()
    target = outdir / "fix.patch"
    proc, _ws, out = _run(tmp_path, "bypass-approvals", _patch_script(target))
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert not target.exists()
    assert _summary(out)["args"]["extra_dirs"] == []


def test_run_help_and_the_top_level_help_mention_the_command() -> None:
    proc = subprocess.run(
        [sys.executable, "-m", "coworker.cli", "run", "--help"],
        env=_env(), capture_output=True, text=True, timeout=120,
    )
    assert proc.returncode == 0 and "usage: openworker run" in proc.stdout
    assert "--auto-answer" in proc.stdout and "--isolated" in proc.stdout
    assert "--approval-mode" in proc.stdout and "--coworker" in proc.stdout
    assert "--scripted" not in proc.stdout  # test-only flag stays hidden
    top = subprocess.run(
        [sys.executable, "-m", "coworker.cli"], env=_env(), capture_output=True, text=True, timeout=120
    )
    assert "  run  " in top.stdout and "--prompt" in top.stdout


@pytest.mark.parametrize(
    "old",
    [
        ["--mode", "bypass-approvals"], ["--persona", "code"], ["--attendance", "auto"],
        ["--approval-mode", "interactive"], ["--prompt-text", "x"],
    ],
)
def test_the_earlier_flag_names_are_gone(tmp_path: Path, old: list[str]) -> None:
    # `--mode` in particular must be refused, not read as a shortened `--model`.
    proc, ws, out = _run(tmp_path, "ask", extra=old)
    assert proc.returncode == 2 and "openworker run: error:" in proc.stderr
    assert not (out / "summary.json").exists() and not (ws / "hello.txt").exists()


def test_an_unknown_coworker_id_stops_the_run(tmp_path: Path) -> None:
    proc, ws, out = _run(tmp_path, "bypass-approvals", extra=["--coworker", "no-such-coworker"])
    assert proc.returncode == 2
    assert "no-such-coworker" in proc.stderr and "cowork" in proc.stderr
    assert not (out / "summary.json").exists()


def test_the_workspace_defaults_to_the_current_folder(tmp_path: Path) -> None:
    here = tmp_path / "here"
    here.mkdir()
    script = tmp_path / "script.json"
    script.write_text(json.dumps(SCRIPT), encoding="utf-8")
    out = tmp_path / "out"
    cmd = [
        sys.executable, "-m", "coworker.cli", "run", "--prompt", TASK,
        "--model", "anthropic/claude-sonnet-5", "--approval-mode", "bypass-approvals",
        "--out", str(out), "--scripted", str(script), "--timeout-seconds", "120",
    ]
    proc = subprocess.run(cmd, env=_env(None), cwd=here, capture_output=True, text=True, timeout=300)
    assert proc.returncode == 0, proc.stderr
    assert _summary(out)["args"]["workspace"] == str(here.resolve())


def _first_user_text(out: Path) -> str:
    return next(m["content"] for m in _messages(out) if m["role"] == "user")


def _run_piped(tmp_path: Path, stdin: str, extra: list[str] | None = None) -> tuple[subprocess.CompletedProcess, Path]:
    ws = tmp_path / "ws"
    ws.mkdir(exist_ok=True)
    out = tmp_path / "out"
    script = tmp_path / "script.json"
    script.write_text(json.dumps(SCRIPT), encoding="utf-8")
    cmd = [
        sys.executable, "-m", "coworker.cli", "run", "--workspace", str(ws),
        "--model", "anthropic/claude-sonnet-5", "--approval-mode", "bypass-approvals",
        "--out", str(out), "--scripted", str(script), "--timeout-seconds", "120",
        *(extra or []),
    ]
    proc = subprocess.run(cmd, env=_env(None), input=stdin, capture_output=True, text=True, timeout=300)
    return proc, out


def test_the_task_can_be_piped_in_on_standard_input(tmp_path: Path) -> None:
    task = "First line of the task.\nSecond line of the task.\n"
    proc, out = _run_piped(tmp_path, task)
    assert proc.returncode == 0, proc.stderr
    assert _first_user_text(out) == task

    proc, out = _run_piped(tmp_path, task, extra=["--prompt-file", "-"])
    assert proc.returncode == 0, proc.stderr
    assert _first_user_text(out) == task


def test_an_empty_standard_input_stops_the_run(tmp_path: Path) -> None:
    proc, out = _run_piped(tmp_path, "")
    assert proc.returncode == 2
    assert "--prompt" in proc.stderr
    assert not (out / "summary.json").exists()


def test_ask_is_the_default_and_the_engine_gets_its_own_name_for_it(tmp_path: Path) -> None:
    from coworker.headless.runner import parse_args

    base = ["--prompt", "x", "--model", "anthropic/claude-sonnet-5", "--out", str(tmp_path)]
    assert parse_args(base).mode == "interactive"  # the default is ask
    assert parse_args([*base, "--approval-mode", "ask"]).mode == "interactive"
    assert parse_args([*base, "--approval-mode", "auto-approve"]).mode == "auto-approve"
    with pytest.raises(SystemExit):
        parse_args([*base, "--approval-mode", "plan"])


# -- --no-web-tools ------------------------------------------------------------------------

WEB_SCRIPT = [
    {"text": "Let me look that up.", "tool_calls": [{"name": "web_fetch", "arguments": {"url": "not-a-url"}}]},
    {"text": "And search.", "tool_calls": [{"name": "web_search", "arguments": {"query": "anything"}}]},
    {"text": "Done.", "usage": {"input": 100, "output": 10}},
]


def _tool_results(out: Path) -> list[str]:
    return [str(m.get("content")) for m in _messages(out) if m["role"] == "tool"]


def test_no_web_tools_withholds_web_search_and_web_fetch(tmp_path: Path) -> None:
    proc, _ws, out = _run(tmp_path, "bypass-approvals", WEB_SCRIPT, extra=["--no-web-tools"])
    assert proc.returncode == 0, proc.stdout + proc.stderr
    # Both calls meet the engine's unknown-tool answer: the tools were never registered.
    results = _tool_results(out)
    assert sum("unknown tool" in r for r in results) == 2, results
    # The record says so, in both places a reader looks.
    assert _summary(out)["args"]["web_tools"] is False
    traj = json.loads((tmp_path / "logs" / "trajectory.json").read_text(encoding="utf-8"))
    assert json.dumps(traj).count('"web_tools": false') >= 1


def test_web_tools_are_offered_unless_withheld(tmp_path: Path) -> None:
    # web_fetch rejects a non-URL before any network I/O, which proves the tool is present
    # without the test reaching the internet.
    proc, _ws, out = _run(tmp_path, "bypass-approvals", WEB_SCRIPT[:1] + WEB_SCRIPT[2:])
    assert proc.returncode == 0, proc.stdout + proc.stderr
    results = _tool_results(out)
    assert not any("unknown tool" in r for r in results), results
    assert any("http://" in r for r in results), results
    assert _summary(out)["args"]["web_tools"] is True


# -- context-summary calls belong to the run (OPE-329) --------------------------------------

# Must clear the summary quality gate: all eight sections, past the minimum length.
_SUMMARY_TEXT = "\n".join(
    f"## {name}\nenough detail in this section to clear the summary minimum length"
    for name in (
        "Primary request and intent",
        "Key concepts and decisions",
        "Artifacts and files",
        "Errors and fixes",
        "All user messages",
        "Pending tasks",
        "Current work",
        "Next step",
    )
)

# The second reply reports a context past the forced trigger, so the engine summarises
# before its third call; the scripted model answers that call with the third entry.
COMPACTING_SCRIPT = [
    {
        "text": "I will create the file.",
        "tool_calls": [{"name": "write_file", "arguments": {"path": "hello.txt", "content": "hello " * 400}}],
        "usage": {"input": 900, "output": 30},
        "served_by": "Pinned Host",
    },
    {
        "text": "Now reading it back.",
        "tool_calls": [{"name": "read_file", "arguments": {"path": "hello.txt"}}],
        "usage": {"input": 5000, "output": 30},
        "served_by": "Pinned Host",
    },
    {"text": _SUMMARY_TEXT, "usage": {"input": 700, "output": 250, "cache_write": 40}, "served_by": "Other Host"},
    {"text": "The file says hello. Done.", "usage": {"input": 300, "output": 40, "cache_read": 100}, "served_by": "Pinned Host"},
]


def test_summary_calls_are_counted_in_tokens_cost_and_served_by(tmp_path: Path) -> None:
    proc, _ws, out = _run(
        tmp_path,
        "bypass-approvals",
        COMPACTING_SCRIPT,
        extra=["--compaction-cap-tokens", "2000", "--compaction-summary-effort", "low"],
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    summary = _summary(out)
    assert summary["outcome"] == "completed"
    assert [c["trimmed"] for c in summary["compactions"]] == [False]

    calls = _calls(out)
    assert [c["method"] for c in calls] == ["stream", "stream", "complete", "stream"]
    assert calls[2]["effort"]["requested"] == "low"  # the summary call got its own level
    assert all(c["effort"] is None for c in calls if c["method"] == "stream")

    # Three replies in the loop plus one summary call; the totals cover all four.
    assert summary["model_calls"] == 3 and summary["summary_calls"] == 1
    assert summary["summary_tokens"] == {"input": 700, "output": 250, "cache_read": 0, "cache_write": 40}
    assert summary["tokens"] == {"input": 6900, "output": 350, "cache_read": 100, "cache_write": 40}
    # The host that served the summary shows up beside the one that served the loop.
    assert summary["served_by"] == ["Other Host", "Pinned Host"]
    assert summary["args"]["compaction_summary_effort"] == "low"

    # The trajectory totals are sums over its steps; the summary call is stated beside them.
    metrics = json.loads((out / "trajectory.json").read_text(encoding="utf-8"))["final_metrics"]
    extra = metrics["extra"]["summary_calls"]
    assert extra["count"] == 1 and extra["tokens"] == summary["summary_tokens"]
    assert extra["cost_usd"] > 0
    assert abs(summary["cost_usd"] - (metrics["total_cost_usd"] + extra["cost_usd"])) < 1e-6


def test_a_run_without_compaction_reports_no_summary_calls(tmp_path: Path) -> None:
    proc, _ws, out = _run(tmp_path, "bypass-approvals")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    summary = _summary(out)
    assert summary["summary_calls"] == 0
    assert summary["summary_tokens"] == {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0}
    metrics = json.loads((out / "trajectory.json").read_text(encoding="utf-8"))["final_metrics"]
    assert "summary_calls" not in metrics["extra"]
