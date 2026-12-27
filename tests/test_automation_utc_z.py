"""Tests for UTC Z suffix handling in one-time schedules (Python 3.10+ compatibility)."""
import importlib.util
import sys
import types
from pathlib import Path


def _load_store_module():
    # Load coworker.automation.models and store without importing coworker.automation.__init__ (aisuite)
    pkg = types.ModuleType("coworker")
    pkg.__path__ = [str(Path("coworker").resolve())]
    auto_pkg = types.ModuleType("coworker.automation")
    auto_pkg.__path__ = [str(Path("coworker/automation").resolve())]
    sys.modules.setdefault("coworker", pkg)
    sys.modules.setdefault("coworker.automation", auto_pkg)

    for name in ("models", "store"):
        spec = importlib.util.spec_from_file_location(
            f"coworker.automation.{name}",
            Path(f"coworker/automation/{name}.py").resolve(),
        )
        mod = importlib.util.module_from_spec(spec)
        sys.modules[f"coworker.automation.{name}"] = mod
        spec.loader.exec_module(mod)
    return sys.modules["coworker.automation.models"], sys.modules["coworker.automation.store"]


def test_once_schedule_with_utc_z_suffix():
    models, store = _load_store_module()
    task = models.ScheduledTask(
        title="Test",
        instructions="Test",
        workspace=".",
        schedule=models.Schedule(kind="once", fire_at="2026-07-01T09:00:00Z", timezone="Asia/Tokyo"),
    )
    assert store.compute_next_run(task, after=1782896340) == 1782896400.0
