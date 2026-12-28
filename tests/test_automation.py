"""Tests for automation — models, store, next-run math, scheduler loop, tools, REST.

No network and no LLM: the scheduler's runner is injected with a fake; the agent-facing tools
operate on a real SQLite store; execution policy (catch-up, overlap) is exercised directly.
"""

from __future__ import annotations

import asyncio
import time
from datetime import datetime, timezone

import pytest

from coworker.automation import (
    Schedule,
    ScheduledTask,
    Scheduler,
    TaskRun,
    TaskStore,
    compute_next_run,
)
from coworker.automation.tools import scheduling_tools


def _task(**kw) -> ScheduledTask:
    kw.setdefault("title", "Daily brief")
    kw.setdefault("instructions", "search the web and brief me")
    kw.setdefault("schedule", Schedule(kind="cron", cron="10 19 * * *"))
    kw.setdefault("workspace", "/tmp/cw-auto")
    return ScheduledTask(**kw)


# -- model / schedule ----------------------------------------------------------
def test_schedule_human():
    assert Schedule("cron", cron="10 19 * * *").human() == "Every day at ~7:10 PM"
    # Cron day-of-week: 0 (and 7) = Sunday, 1 = Monday … 6 = Saturday.
    assert "Sunday" in Schedule("cron", cron="0 9 * * 0").human()
    assert "Monday" in Schedule("cron", cron="0 9 * * 1").human()
    assert "Saturday" in Schedule("cron", cron="0 9 * * 6").human()
    assert "Sunday" in Schedule("cron", cron="0 9 * * 7").human()  # 7 also Sunday
    assert Schedule("cron", cron="0 9 5 * *").human() == "Monthly on day 5 at ~9:00 AM"
    assert Schedule("once", fire_at="2026-07-01T09:00:00").human().startswith("Once at")


def test_weekly_label_matches_croniter_fire_day():
    """The rendered weekday must equal the day croniter actually fires on (regression: a
    Monday-first name list indexed by cron dow labelled every weekly schedule a day late)."""
    from croniter import croniter

    for dow in range(7):
        label = Schedule("cron", cron=f"0 9 * * {dow}").human()
        base = datetime(2026, 7, 20, 0, 0)  # a Monday
        fires = croniter(f"0 9 * * {dow}", base).get_next(datetime)
        assert fires.strftime("%A") in label, (dow, label, fires.strftime("%A"))


def test_task_gets_own_thread_id():
    t = _task()
    assert t.task_session_id == f"__task__{t.id}"
    assert t.public()["schedule"] == "Every day at ~7:10 PM"


def test_compute_next_run_cron_explicit_utc():
    t = _task(schedule=Schedule(kind="cron", cron="10 19 * * *", timezone="UTC"))
    after = datetime(2026, 6, 5, 18, 0, tzinfo=timezone.utc).timestamp()
    nxt = compute_next_run(t, after=after)
    assert datetime.fromtimestamp(nxt, tz=timezone.utc) == datetime(
        2026, 6, 5, 19, 10, tzinfo=timezone.utc
    )


def test_compute_next_run_defaults_to_local_time():
    """Default 'local' tz: '7:10pm' fires at 19:10 on the *machine's* clock, not UTC."""
    t = _task()  # Schedule default timezone == "local"
    assert t.schedule.timezone == "local"
    nxt = compute_next_run(t)
    local = datetime.fromtimestamp(nxt).astimezone()
    assert (local.hour, local.minute) == (19, 10)


def test_compute_next_run_once_in_past_is_none():
    past = "2020-01-01T00:00:00+00:00"
    t = _task(schedule=Schedule(kind="once", fire_at=past))
    assert compute_next_run(t) is None


@pytest.mark.skipif(not hasattr(time, "tzset"), reason="changing the process timezone for DST requires time.tzset")
def test_compute_next_run_once_local_is_dst_aware(monkeypatch):
    """A one-time 'local' task set while EDT is in effect but firing on a winter EST date must
    fire at the requested wall-clock, not an hour off. Binding the naive datetime to the
    offset in effect at compute time (the old bug) misfired by the DST delta."""
    import time as _time

    monkeypatch.setenv("TZ", "America/New_York")
    _time.tzset()
    try:
        # Compute "now" during summer (EDT, -04:00); the task fires on a winter date (EST).
        summer_now = datetime(2026, 7, 1, 12, 0).timestamp()
        t = _task(schedule=Schedule(kind="once", fire_at="2026-12-25T08:00:00"))
        nxt = compute_next_run(t, after=summer_now)
        fires_local = datetime.fromtimestamp(nxt)
        assert (fires_local.hour, fires_local.minute) == (8, 0)
        assert fires_local.date() == datetime(2026, 12, 25, 8, 0).date()
    finally:
        monkeypatch.delenv("TZ", raising=False)
        _time.tzset()


# -- store ---------------------------------------------------------------------
def test_store_crud_and_due(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    t = _task(
        schedule=Schedule(kind="cron", cron="* * * * *")
    )  # every minute → due soon
    store.save(t)
    assert store.get(t.id).title == "Daily brief"
    assert [x.id for x in store.list()] == [t.id]
    # next_run computed + due() finds it once we're past next_run
    due = store.due(now=t.next_run + 1)
    assert [x.id for x in due] == [t.id]
    # disabled tasks are not due
    t.enabled = False
    store.save(t)
    assert store.due(now=t.next_run + 1 if t.next_run else 9e9) == []
    assert store.delete(t.id) is True and store.get(t.id) is None


def test_store_runs_history(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    t = _task()
    store.save(t)
    store.add_run(TaskRun(task_id=t.id, status="ok", result_text="hi"))
    store.add_run(TaskRun(task_id=t.id, status="error", error="boom"))
    runs = store.runs(t.id)
    assert len(runs) == 2 and runs[0].status in ("ok", "error")


# -- scheduler loop ------------------------------------------------------------
async def test_scheduler_runs_due_task_and_advances(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    t = _task(schedule=Schedule(kind="cron", cron="* * * * *"))
    store.save(t)
    # force it due now
    t.next_run = 1.0
    store.save(t)
    t.next_run = 1.0  # save() recomputes; push it into the past again
    store._conn.execute("UPDATE scheduled_tasks SET next_run=1.0 WHERE id=?", (t.id,))
    store._conn.commit()

    ran: list[str] = []
    ran_once = asyncio.Event()

    async def runner(task, trigger, run):
        ran.append(task.id)
        ran_once.set()
        run.status = "ok"
        return run

    sched = Scheduler(store, runner, tick_seconds=0.05)
    sched.start()
    # Wait for the run instead of sleeping a fixed window: with an every-minute cron, a
    # fixed sleep that happens to straddle a minute boundary lets the advanced task come
    # due AGAIN and legitimately fire twice. Stopping right after the first run (the
    # advance is synchronous once the runner returns) makes the single-fire assertion
    # deterministic.
    await asyncio.wait_for(ran_once.wait(), timeout=5.0)
    await sched.stop()
    assert ran == [t.id]
    advanced = store.get(t.id)
    assert advanced.run_count == 1 and advanced.last_status == "ok"
    assert (
        advanced.next_run is not None and advanced.next_run > 1.0
    )  # moved to the future


async def test_scheduler_skips_overlapping_run(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    t = _task()
    store.save(t)
    gate = asyncio.Event()
    started = 0

    async def slow_runner(task, trigger, run):
        nonlocal started
        started += 1
        await gate.wait()
        run.status = "ok"
        return run

    sched = Scheduler(store, slow_runner)
    first = asyncio.create_task(sched.run_task(t, trigger="manual"))
    await asyncio.sleep(0.02)
    second = await sched.run_task(t, trigger="manual")  # overlaps → skipped
    assert second is None and started == 1
    gate.set()
    await first


# -- agent-facing tools --------------------------------------------------------
def test_create_and_list_tools(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    origin = {
        "surface": "cowork",
        "session_id": "s1",
        "workspace": "/tmp/ws",
        "agent": "cowork",
    }
    tools = {
        t.__name__: t
        for t in scheduling_tools(store, origin=origin, default_workspace="/tmp/ws")
    }

    out = tools["create_scheduled_task"](
        title="Brief", instructions="brief me", cron="10 19 * * *"
    )
    assert out["ok"] and out["schedule"] == "Every day at ~7:10 PM"
    # create surfaces a confirm card → gated
    assert (
        tools["create_scheduled_task"].__aisuite_tool_metadata__.requires_approval
        is True
    )

    listed = tools["list_scheduled_tasks"]()["tasks"]
    assert (
        len(listed) == 1
        and listed[0]["origin_session_id" if False else "title"] == "Brief"
    )
    saved = store.list()[0]
    assert saved.origin_session_id == "s1" and saved.workspace == "/tmp/ws"

    bad = tools["create_scheduled_task"](title="x", instructions="y", cron="not-a-cron")
    assert "invalid cron" in bad["error"]
    none = tools["create_scheduled_task"](title="x", instructions="y")
    assert "error" in none  # neither cron nor fire_at


def test_update_and_delete_tools(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    tools = {
        t.__name__: t
        for t in scheduling_tools(
            store, origin={"workspace": "/tmp/ws"}, default_workspace="/tmp/ws"
        )
    }
    tid = tools["create_scheduled_task"](
        title="X", instructions="do", cron="0 9 * * *"
    )["id"]
    assert (
        tools["update_scheduled_task"](id=tid, enabled=False)["task"]["enabled"]
        is False
    )
    assert store.get(tid).next_run is None  # disabled → no next run
    assert tools["delete_scheduled_task"](id=tid)["ok"] is True
    assert tools["update_scheduled_task"](id=tid)["error"]


# -- run persists as a continuable session -------------------------------------
async def test_scheduled_run_persists_continuable_session(tmp_path, monkeypatch):
    from coworker.providers import AssistantTurn, ModelCapabilities, ProviderClient
    from coworker.server.manager import SessionManager, _last_assistant_text

    class ScriptedProvider(ProviderClient):
        def __init__(self, turns):
            self._turns = list(turns)

        def complete(self, *, model, messages, tools=None, **settings):
            return self._turns.pop(0)

        def capabilities(self, model):
            return ModelCapabilities()

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    ws = tmp_path / "ws"
    ws.mkdir()
    # two turns: the scheduled run, then a follow-up question
    provider = ScriptedProvider(
        [
            AssistantTurn(text="Daily brief: all quiet.", finish_reason="stop"),
            AssistantTurn(text="Sure — here is more detail.", finish_reason="stop"),
        ]
    )
    manager = SessionManager(data_dir=tmp_path / "data", provider=provider)
    task = _task(workspace=str(ws), agent="cowork")
    manager.task_store.save(task)

    run = await manager._run_scheduled_task(task, trigger="manual")
    assert run.status == "ok" and run.session_id == f"__run__{run.run_id}"
    assert run.result_text == "Daily brief: all quiet."

    # the run is now a real, reopenable session with the transcript
    record = manager.session_store.load(run.session_id)
    assert (
        record is not None
        and record.workspace
        and any("Scheduled run" in (m.get("content") or "") for m in record.messages)
    )
    # …and it is continuable: a follow-up turn reuses the same thread
    engine = manager.get_engine(run.session_id, workspace=str(ws), agent="cowork")
    async for _ in engine.run("tell me more"):
        pass
    assert _last_assistant_text(engine.messages) == "Sure — here is more detail."


def test_task_engine_has_no_scheduling_tools(tmp_path, monkeypatch):
    """A scheduled run executes its instructions — it must not be able to (re)schedule. With
    instructions like 'every day at 5:32pm, prepare…', an agent holding create_scheduled_task
    creates another automation instead of doing the task."""
    from coworker.providers import (
        AssistantTurn as _AT,
        ModelCapabilities,
        ProviderClient,
    )
    from coworker.server import SessionManager

    class _Provider(ProviderClient):
        def complete(self, *, model, messages, tools=None, **settings):
            return _AT(text="ok", finish_reason="stop")

        def capabilities(self, model):
            return ModelCapabilities()

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    ws = tmp_path / "ws"
    ws.mkdir()
    manager = SessionManager(data_dir=tmp_path / "data", provider=_Provider())
    task = _task(workspace=str(ws), agent="cowork")
    manager.task_store.save(task)

    engine = manager._build_task_engine(task, session_id="__run__test")
    names = set(engine.registry.names())
    assert "create_scheduled_task" not in names
    assert "update_scheduled_task" not in names
    assert "write_file" in names  # the deliverable tools are still there


async def test_manual_run_prepare_and_finalize(tmp_path, monkeypatch):
    from coworker.providers import AssistantTurn, ModelCapabilities, ProviderClient
    from coworker.server.manager import SessionManager

    class ScriptedProvider(ProviderClient):
        def __init__(self, turns):
            self._turns = list(turns)

        def complete(self, *, model, messages, tools=None, **settings):
            return self._turns.pop(0)

        def capabilities(self, model):
            return ModelCapabilities()

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    ws = tmp_path / "ws"
    ws.mkdir()
    manager = SessionManager(
        data_dir=tmp_path / "data",
        provider=ScriptedProvider(
            [AssistantTurn(text="Done — briefing ready.", finish_reason="stop")]
        ),
    )
    task = _task(workspace=str(ws), agent="cowork")
    manager.task_store.save(task)

    # prepare: a "running" run + a session to open live (NOT executed yet)
    prep = manager.prepare_manual_run(task.id)
    assert prep["ok"] and prep["session_id"] == f"__run__{prep['run_id']}"
    # The prompt wraps the instructions in execute-now framing (so the live agent runs the task
    # instead of re-scheduling it) and carries them verbatim.
    assert prep["agent"] == "cowork"
    assert task.instructions in prep["prompt"]
    assert "do not create or modify any scheduled tasks" in prep["prompt"]
    assert manager.task_store.runs(task.id)[0].status == "running"

    # the GUI drives the run live over the session, then finalize records the outcome
    engine = manager.get_engine(prep["session_id"], workspace=str(ws), agent="cowork")
    async for _ in engine.run(prep["prompt"]):
        pass
    manager.save(prep["session_id"], engine)

    out = manager.finalize_manual_run(task.id, prep["run_id"])
    assert out["ok"] and out["run"]["status"] == "ok"
    assert out["run"]["result_text"] == "Done — briefing ready."
    assert manager.task_store.get(task.id).run_count == 1


# -- REST ----------------------------------------------------------------------
def test_automations_rest(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from coworker.server.app import create_app
    from coworker.server.manager import SessionManager

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    manager = SessionManager(data_dir=tmp_path / "data")
    # seed a task directly via the store
    t = _task(workspace=str(tmp_path / "ws"))
    manager.task_store.save(t)
    client = TestClient(create_app(manager))

    tasks = client.get("/v1/automations").json()["tasks"]
    assert (
        tasks[0]["title"] == "Daily brief"
        and tasks[0]["schedule"] == "Every day at ~7:10 PM"
    )
    assert (
        client.patch(f"/v1/automations/{t.id}", json={"enabled": False}).json()["task"][
            "enabled"
        ]
        is False
    )
    assert client.get(f"/v1/automations/{t.id}").json()["task"]["id"] == t.id
    assert client.delete(f"/v1/automations/{t.id}").json()["ok"] is True


# -- unseen-run tracking (UX-023 sidebar badges) --------------------------------
def test_unseen_runs_counted_and_cleared_by_mark_seen(tmp_path, monkeypatch):
    """list_automations surfaces unseen counts (runs after the seen mark), with
    unseen_failed keyed to the NEWEST unseen run; mark_automation_seen clears them
    and later runs count fresh."""
    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    from coworker.server.manager import SessionManager

    manager = SessionManager(data_dir=tmp_path / "data")
    t = manager.task_store.save(_task())
    manager.task_store.add_run(TaskRun(task_id=t.id, status="ok"))
    manager.task_store.add_run(TaskRun(task_id=t.id, status="error"))

    row = manager.list_automations()["tasks"][0]
    assert row["unseen_runs"] == 2
    assert row["unseen_failed"] is True  # newest unseen run errored

    assert manager.mark_automation_seen(t.id)["ok"]
    row = manager.list_automations()["tasks"][0]
    assert row["unseen_runs"] == 0 and row["unseen_failed"] is False

    time.sleep(0.01)  # a run strictly after the seen mark
    manager.task_store.add_run(TaskRun(task_id=t.id, status="ok"))
    row = manager.list_automations()["tasks"][0]
    assert row["unseen_runs"] == 1 and row["unseen_failed"] is False

    assert not manager.mark_automation_seen("task-nope")["ok"]


@pytest.mark.asyncio
async def test_scheduled_run_broadcasts_run_started_event(tmp_path, monkeypatch):
    """UX-026: the moment a scheduled run starts, every /ws/events socket hears
    automation_run_started (the top-right toast). Dead sockets drop silently."""
    from coworker.providers import AssistantTurn, ModelCapabilities, ProviderClient
    from coworker.server.manager import SessionManager

    class ScriptedProvider(ProviderClient):
        def complete(self, *, model, messages, tools=None, **settings):
            return AssistantTurn(text="done", finish_reason="stop")

        def capabilities(self, model):
            return ModelCapabilities()

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    ws = tmp_path / "ws"
    ws.mkdir()
    manager = SessionManager(data_dir=tmp_path / "data", provider=ScriptedProvider())
    task = _task(workspace=str(ws), agent="cowork")
    manager.task_store.save(task)

    heard: list = []

    async def listener(message):
        heard.append(message)

    async def dead(message):
        raise RuntimeError("socket gone")

    manager.register_event_client(listener)
    manager.register_event_client(dead)
    run = await manager._run_scheduled_task(task, trigger="schedule")

    (event,) = [m for m in heard if m["type"] == "automation_run_started"]
    assert event["data"]["task_id"] == task.id
    assert event["data"]["task_title"] == task.title
    assert event["data"]["session_id"] == run.session_id
    assert event["data"]["trigger"] == "schedule"
    assert dead not in manager._event_clients  # dropped, not fatal


# -- Issue #621: Timeout, retry/backoff, force_stop ----------------------------
@pytest.mark.asyncio
async def test_scheduler_run_timeout_and_releases_overlap_guard(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    t = _task(timeout_seconds=0.05)
    store.save(t)

    timeout_called = asyncio.Event()
    timed_out_task_id = None

    async def on_timeout(task, run):
        nonlocal timed_out_task_id
        timed_out_task_id = task.id
        timeout_called.set()

    async def slow_runner(task, trigger, run):
        await asyncio.sleep(1.0)
        run.status = "ok"
        return run

    sched = Scheduler(store, slow_runner, on_timeout=on_timeout)
    run = await sched.run_task(t, trigger="schedule")

    assert run is not None
    assert run.status == "timed_out"
    assert "timed out after 0.05s" in (run.error or "")
    # Overlap guard must be released
    assert t.id not in sched._running_ids
    assert timed_out_task_id == t.id

    # Can immediately run again because overlap guard was cleared
    async def fast_runner(task, trigger, run):
        run.status = "ok"
        return run

    sched.runner = fast_runner
    run2 = await sched.run_task(t, trigger="manual")
    assert run2 is not None
    assert run2.status == "ok"


@pytest.mark.asyncio
async def test_scheduler_error_retry_exponential_backoff(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    t = _task(
        max_retries=2,
        retry_backoff_seconds=10.0,
        schedule=Schedule(kind="cron", cron="0 9 * * *"),
    )
    store.save(t)

    attempts = 0

    async def failing_runner(task, trigger, run):
        nonlocal attempts
        attempts += 1
        run.status, run.error = "error", "service unavailable"
        return run

    sched = Scheduler(store, failing_runner)

    # Attempt 1: First failure schedules retry 1 with 10s backoff (10 * 2^0 = 10)
    before_1 = time.time()
    run1 = await sched.run_task(t, trigger="schedule")
    assert run1.status == "error"
    fresh1 = store.get(t.id)
    assert fresh1.retry_count == 1
    assert fresh1.next_run is not None
    assert fresh1.next_run >= before_1 + 9.9
    assert fresh1.next_run <= before_1 + 12.0

    # Attempt 2: Second failure schedules retry 2 with 20s backoff (10 * 2^1 = 20)
    before_2 = time.time()
    run2 = await sched.run_task(fresh1, trigger="retry")
    assert run2.status == "error"
    fresh2 = store.get(t.id)
    assert fresh2.retry_count == 2
    assert fresh2.next_run >= before_2 + 19.9
    assert fresh2.next_run <= before_2 + 23.0

    # Attempt 3: Third failure exhausts retries -> retry_count resets to 0 and cron resumes
    run3 = await sched.run_task(fresh2, trigger="retry")
    assert run3.status == "error"
    fresh3 = store.get(t.id)
    assert fresh3.retry_count == 0
    # Next run is computed normally from cron (tomorrow at 9am), not backoff
    assert fresh3.next_run is not None


@pytest.mark.asyncio
async def test_scheduler_force_stop(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    t = _task(timeout_seconds=10.0)
    store.save(t)

    hang_event = asyncio.Event()

    async def hanging_runner(task, trigger, run):
        await hang_event.wait()
        run.status = "ok"
        return run

    sched = Scheduler(store, hanging_runner)
    run_task = asyncio.create_task(sched.run_task(t, trigger="schedule"))

    # Give task a moment to start and claim guard
    await asyncio.sleep(0.05)
    assert t.id in sched._running_ids

    # User calls force_stop
    stopped = sched.force_stop(t.id)
    assert stopped is True
    assert t.id in sched._running_ids  # cancellation must finish before another run starts

    run = await run_task
    assert t.id not in sched._running_ids
    assert run is not None
    assert run.status == "cancelled"
    assert "Force stopped" in (run.error or "")


def test_automations_rest_force_stop_and_settings(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from coworker.server.app import create_app
    from coworker.server.manager import SessionManager

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    manager = SessionManager(data_dir=tmp_path / "data")
    t = _task(
        workspace=str(tmp_path / "ws"),
        timeout_seconds=300.0,
        max_retries=3,
        retry_backoff_seconds=30.0,
    )
    manager.task_store.save(t)
    client = TestClient(create_app(manager))

    # Get automation details
    data = client.get(f"/v1/automations/{t.id}").json()["task"]
    assert data["timeout_seconds"] == 300.0
    assert data["max_retries"] == 3
    assert data["retry_backoff_seconds"] == 30.0

    # Patch timeout and retries
    res = client.patch(
        f"/v1/automations/{t.id}",
        json={"timeout_seconds": 600.0, "max_retries": 5},
    ).json()
    assert res["ok"]
    assert res["task"]["timeout_seconds"] == 600.0
    assert res["task"]["max_retries"] == 5

    # Force stop endpoint
    stop_res = client.post(f"/v1/automations/{t.id}/stop").json()
    assert stop_res["ok"] is True
    assert stop_res["task_id"] == t.id


async def test_manager_timeout_finishes_the_original_run(tmp_path, monkeypatch):
    from coworker.server.manager import SessionManager

    manager = SessionManager(data_dir=tmp_path / "data")
    class HungEngine:
        messages = []
        interrupted = False
        async def run(self, _):
            await asyncio.Event().wait()
            yield None
        def request_interrupt(self):
            self.interrupted = True
    engine = HungEngine()
    monkeypatch.setattr(manager, "_build_task_engine", lambda *a, **k: engine)
    monkeypatch.setattr(manager, "save", lambda *a, **k: None)
    task = _task(workspace=str(tmp_path), timeout_seconds=0.02)
    manager.task_store.save(task)
    result = await manager.scheduler.run_task(task, trigger="schedule")
    runs = manager.task_store.runs(task.id)
    assert len(runs) == 1
    assert runs[0].run_id == result.run_id
    assert runs[0].status == "timed_out"
    assert runs[0].finished_at is not None
    assert engine.interrupted


async def test_force_stop_keeps_overlap_guard_through_cleanup(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    task = _task(timeout_seconds=10)
    store.save(task)
    started, cleaning, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    async def runner(task, trigger, run):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cleaning.set()
            await release.wait()
    sched = Scheduler(store, runner)
    pending = asyncio.create_task(sched.run_task(task, trigger="manual"))
    await started.wait()
    assert sched.force_stop(task.id)
    await cleaning.wait()
    assert await sched.run_task(task, trigger="manual") is None
    release.set()
    assert (await pending).status == "cancelled"
    assert task.id not in sched._running_ids


@pytest.mark.asyncio
async def test_cancelled_scheduled_run_is_not_left_running(tmp_path, monkeypatch):
    from coworker.server.manager import SessionManager

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    workspace = tmp_path / "ws"
    workspace.mkdir()
    manager = SessionManager(data_dir=tmp_path / "data")
    task = manager.task_store.save(_task(workspace=str(workspace)))
    started = asyncio.Event()
    interrupted = False

    class BlockingEngine:
        messages = []

        async def run(self, _opening, **_kw):
            started.set()
            await asyncio.Event().wait()
            yield

        def request_interrupt(self):
            nonlocal interrupted
            interrupted = True

    monkeypatch.setattr(
        manager,
        "_build_task_engine",
        lambda _task, *, session_id: BlockingEngine(),
    )

    pending = asyncio.create_task(
        manager._run_scheduled_task(task, trigger="schedule")
    )
    await asyncio.wait_for(started.wait(), timeout=1.0)
    (initial,) = manager.task_store.runs(task.id)
    assert initial.status == "running"

    pending.cancel()
    with pytest.raises(asyncio.CancelledError):
        await pending

    (stored,) = manager.task_store.runs(task.id)
    assert stored.run_id == initial.run_id
    assert stored.status == "error"
    assert stored.finished_at is not None
    assert stored.error == "cancelled during scheduler shutdown"
    assert interrupted is True


@pytest.mark.asyncio
async def test_cancelled_start_broadcast_is_not_left_running(tmp_path, monkeypatch):
    from coworker.server.manager import SessionManager

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    workspace = tmp_path / "ws"
    workspace.mkdir()
    manager = SessionManager(data_dir=tmp_path / "data")
    task = manager.task_store.save(_task(workspace=str(workspace)))
    broadcast_started = asyncio.Event()

    async def blocking_listener(_message):
        broadcast_started.set()
        await asyncio.Event().wait()

    manager.register_event_client(blocking_listener)
    pending = asyncio.create_task(
        manager._run_scheduled_task(task, trigger="schedule")
    )
    await asyncio.wait_for(broadcast_started.wait(), timeout=1.0)
    pending.cancel()
    with pytest.raises(asyncio.CancelledError):
        await pending

    (stored,) = manager.task_store.runs(task.id)
    assert stored.status == "error"
    assert stored.finished_at is not None
    assert stored.error == "cancelled during scheduler shutdown"


@pytest.mark.asyncio
async def test_cancelled_completion_notification_preserves_success(
    tmp_path, monkeypatch
):
    from coworker.server.manager import SessionManager

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    workspace = tmp_path / "ws"
    workspace.mkdir()
    manager = SessionManager(data_dir=tmp_path / "data")
    task = manager.task_store.save(_task(workspace=str(workspace)))
    notify_started = asyncio.Event()

    class CompletingEngine:
        messages = [{"role": "assistant", "content": "done"}]

        async def run(self, _opening, **_kw):
            if False:
                yield

    async def blocking_notify(_task, _run):
        notify_started.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(
        manager,
        "_build_task_engine",
        lambda _task, *, session_id: CompletingEngine(),
    )
    monkeypatch.setattr(manager, "_notify_task_done", blocking_notify)
    scheduler = Scheduler(manager.task_store, manager._run_scheduled_task)
    pending = asyncio.create_task(scheduler.run_task(task, trigger="schedule"))

    await asyncio.wait_for(notify_started.wait(), timeout=1.0)
    pending.cancel()
    run = await pending

    assert run is not None and run.status == "ok"
    stored = manager.task_store.find_run(run.run_id)
    assert stored is not None and stored.status == "ok"
    updated = manager.task_store.get(task.id)
    assert updated is not None
    assert updated.run_count == 1
    assert updated.last_status == "ok"
