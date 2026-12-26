"""Computer use in the desktop app's server (OPE-486).

A stand-in helper program (`fake_computer_helper.py`) keeps the same rules as the real
one and never touches the screen, and a scripted model stands in for a real one. The
last tests talk to the real helper program when OPENWORKER_COMPUTER_HELPER names it;
they send no input and take no screenshot.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import coworker.computer_use as cu
from coworker.computer_use import ComputerUse, Helper, HelperError, with_tool_image
from coworker.permissions import COMPUTER_USE_TOOL, Mode, PermissionEngine
from coworker.providers import AssistantTurn, ModelCapabilities, ProviderClient, ToolCall
from coworker.server import SessionManager, create_app

FAKE = [sys.executable, str(Path(__file__).with_name("fake_computer_helper.py"))]
NOTEPAD = "c:\\windows\\notepad.exe"


@pytest.fixture(autouse=True)
def _windows(monkeypatch, tmp_path):
    monkeypatch.setattr(cu, "_PLATFORM", "win32")
    monkeypatch.setenv("FAKE_HELPER_LOG", str(tmp_path / "sent.log"))
    monkeypatch.setenv("FAKE_HELPER_ANSWER_WAIT", "1.5")
    monkeypatch.delenv(cu.HELPER_ENV, raising=False)
    monkeypatch.delenv("COWORKER_PARENT_PID", raising=False)


def _sent(tmp_path) -> list[dict]:
    log = tmp_path / "sent.log"
    return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []


class Service:
    """A service on the stand-in helper, with the switches a test turns."""

    def __init__(self, tmp_path, **options):
        self.on = True
        self.questions = False
        self.changes: list[tuple[str, dict]] = []
        self.service = ComputerUse(
            state_dir=tmp_path,
            enabled=lambda: self.on,
            questions_open=lambda: self.questions,
            record=lambda session, change: self.changes.append((session, change)),
            helper=options.pop("helper", FAKE),
            desktop_app=options.pop("desktop_app", True),
            consent_wait=options.pop("consent_wait", 5.0),
        )

    def front(self, kind, app="", name=""):
        self.service._helper.request("test_front", {"kind": kind, "app": app, "name": name})

    def call_in_thread(self, session, arguments, **options):
        box: dict = {}
        thread = threading.Thread(target=lambda: box.update(result=self.service.call(session, arguments, **options)))
        thread.start()
        return thread, box

    def wait_for(self, read, timeout=5.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            value = read(self.service.status())
            if value:
                return value
            time.sleep(0.02)
        raise AssertionError("did not happen in time")

    def grant(self, session, arguments, *, input=False, scope="turn", **options):
        """Make a call, answer the consent question it raises, return the call's result."""
        thread, box = self.call_in_thread(session, arguments, **options)
        consent = self.wait_for(lambda status: status["consent"])
        answer = self.service.answer_consent(consent["id"], allow=True, input=input, scope=scope)
        thread.join(10)
        return box["result"], answer, consent


@pytest.fixture
def desk(tmp_path):
    made = Service(tmp_path)
    yield made
    made.service.close()


# -- where it is offered --------------------------------------------------------------


def test_not_offered_outside_the_desktop_app_or_without_the_helper(tmp_path, monkeypatch):
    browser = Service(tmp_path, desktop_app=False)
    assert "desktop app only" in browser.service.unavailable()
    assert browser.service.call("s", {"action": "observe"})["error"] == "computer_use_unavailable"
    assert browser.service.status()["available"] is False

    monkeypatch.setattr(cu, "helper_path", lambda: None)
    missing = ComputerUse(desktop_app=True, enabled=lambda: True)
    assert "helper" in missing.unavailable()

    monkeypatch.setattr(cu, "_PLATFORM", "linux")
    assert "Windows only" in Service(tmp_path).service.unavailable()


def test_the_desktop_app_is_recognised_by_the_process_that_started_the_server(tmp_path, monkeypatch):
    assert ComputerUse(helper=FAKE).unavailable() is not None
    monkeypatch.setenv("COWORKER_PARENT_PID", "4242")
    assert ComputerUse(helper=FAKE).unavailable() is None


def test_switched_off_in_settings_refuses_and_asks_nobody(desk):
    desk.on = False
    result = desk.service.call("s", {"action": "observe"})
    assert result["error"] == "computer_use_off"
    assert desk.service.status()["consent"] is None
    assert not desk.service._helper.running()  # the helper is not even started


def test_status_never_starts_the_helper(desk):
    status = desk.service.status()
    assert status["available"] and status["enabled"] and status["access"] is None
    assert not desk.service._helper.running()


# -- the consent question -------------------------------------------------------------


def test_the_grant_gives_the_helper_the_agents_name_for_its_mark_on_the_screen(desk):
    sent: list[dict] = []
    control = desk.service._control
    desk.service._control = lambda session, request: (sent.append(request), control(session, request))[1]
    desk.grant("s1", {"action": "observe"}, agent="  Research\nhelper " + "x" * 60)
    names = [request.get("agent") for request in sent if request["action"] == "enable"]
    # One line of at most 40 characters, as the helper asks. Without a name the field is left out.
    assert names == [("Research helper " + "x" * 60)[:40]]
    assert cu._mark_name("\t\n ") == "" and cu._mark_name(None) == ""


def test_one_call_is_given_longer_than_the_helper_waits_for_the_person():
    # The tool waits 2 minutes for the person and allows 75 seconds for the work.
    assert cu.CALL_WAIT > 120 + 75


def test_a_call_raises_the_question_and_waits_for_the_person(desk, tmp_path):
    thread, box = desk.call_in_thread("s1", {"action": "observe"}, agent="Cowork", agent_id="cowork")
    consent = desk.wait_for(lambda status: status["consent"])
    assert consent["session_id"] == "s1" and consent["agent"] == "Cowork" and consent["agent_id"] == "cowork" and consent["input"] is False
    assert thread.is_alive() and "result" not in box  # nothing happens before the answer
    assert desk.service.status()["access"] is None

    assert desk.service.answer_consent(consent["id"], allow=True, input=False, scope="turn") == {"ok": True}
    thread.join(10)
    result = box["result"]
    assert result["observation_id"].startswith("obs_") and result["screenshot"].startswith("shot_")
    access = desk.service.status()["access"]
    assert access["session_id"] == "s1" and access["input"] is False and access["scope"] == "turn"
    assert access["agent"] == "Cowork" and access["agent_id"] == "cowork"
    assert 0 < access["seconds_left"] <= cu.TURN_SECONDS
    assert desk.service.status()["consent"] is None
    enable = [change for _, change in desk.changes if change.get("action") == "enable"]
    assert enable == [{"action": "enable", "input": False, "duration_seconds": 300, "scope": "turn", "enabled": True, "apps": 0}]
    assert _sent(tmp_path) == []


def test_a_model_that_fills_in_every_field_can_still_look_and_act(desk, tmp_path):
    # What GPT-5.6 sent in the desktop app: every field of the schema, with placeholders.
    filled = {"observation_id": "", "x": 0, "y": 0, "text": "", "direction": "down", "amount": 1, "keys": ["ENTER"]}
    result, answer, _ = desk.grant("s1", {"action": "observe", **filled}, input=False, scope="turn")
    assert answer == {"ok": True} and result["observation_id"].startswith("obs_")
    desk.service.stop()
    desk.grant("s1", {**filled, "action": "click", "observation_id": "obs_" + "0" * 32}, input=True, scope="session")
    desk.front("launcher")
    seen = desk.service.call("s1", {"action": "observe", **filled})
    typed = desk.service.call("s1", {**filled, "action": "type", "observation_id": seen["observation_id"], "text": "hi"})
    assert typed.get("input_dispatched") is True, typed
    assert _sent(tmp_path)[-1]["action"] == "type"


def test_session_access_lasts_an_hour_and_carries_control(desk):
    result, answer, consent = desk.grant("s1", {"action": "click", "observation_id": "x", "x": 1, "y": 1}, input=True, scope="session")
    assert answer == {"ok": True} and consent["input"] is True
    assert result["error"] == "stale_observation"  # access was given; the click itself needs a look first
    access = desk.service.status()["access"]
    assert access["input"] is True and access["scope"] == "session"
    assert cu.TURN_SECONDS < access["seconds_left"] <= cu.SESSION_SECONDS


def test_deny_is_not_asked_again_in_the_same_turn(desk):
    thread, box = desk.call_in_thread("s1", {"action": "observe"})
    consent = desk.wait_for(lambda status: status["consent"])
    desk.service.answer_consent(consent["id"], allow=False)
    thread.join(10)
    assert box["result"]["error"] == "consent_denied"

    again = desk.service.call("s1", {"action": "observe"})
    assert again["error"] == "consent_denied" and desk.service.status()["consent"] is None
    # Looking was refused, so control is not offered either.
    assert desk.service.call("s1", {"action": "type", "observation_id": "x", "text": "a"})["error"] == "consent_denied"

    desk.service.turn_finished("s1")  # a new turn may ask again
    thread, box = desk.call_in_thread("s1", {"action": "observe"})
    assert desk.wait_for(lambda status: status["consent"])
    desk.service.stop()
    thread.join(10)


def test_the_person_may_give_less_than_was_asked(desk, tmp_path):
    result, _, consent = desk.grant("s1", {"action": "type", "observation_id": "x", "text": "hi"}, input=False)
    assert consent["input"] is True
    assert result["error"] == "input_disabled"
    assert desk.service.status()["access"]["input"] is False
    # Control was asked and view was given: the same turn does not ask for control again.
    assert desk.service.call("s1", {"action": "type", "observation_id": "x", "text": "hi"})["error"] == "consent_denied"
    assert desk.service.status()["consent"] is None
    assert _sent(tmp_path) == []


def test_the_person_may_give_control_on_a_question_a_look_raised(desk):
    # A task starts with a look. The person who knows it will type gives control once,
    # and the first click raises no second question.
    _, _, consent = desk.grant("s1", {"action": "observe"}, input=True, scope="session")
    assert consent["input"] is False  # what the agent's call needed
    assert desk.service.status()["access"]["input"] is True
    result = desk.service.call("s1", {"action": "click", "observation_id": "obs_" + "0" * 32, "x": 1, "y": 1})
    assert result["error"] == "stale_observation" and desk.service.status()["consent"] is None


def test_view_access_asks_again_before_the_first_click(desk):
    desk.grant("s1", {"action": "observe"}, scope="session")
    desk.service._helper.request("control", {"session": "s1", "request": {"action": "status"}})
    thread, box = desk.call_in_thread("s1", {"action": "click", "observation_id": "x", "x": 1, "y": 1})
    consent = desk.wait_for(lambda status: status["consent"])
    assert consent["input"] is True
    desk.service.answer_consent(consent["id"], allow=True, input=True, scope="session")
    thread.join(10)
    assert desk.service.status()["access"]["input"] is True


def test_an_unanswered_question_is_withdrawn(tmp_path):
    desk = Service(tmp_path, consent_wait=0.4)
    try:
        result = desk.service.call("s1", {"action": "observe"})
        assert result["error"] == "consent_not_answered"
        assert desk.service.status()["consent"] is None and desk.service.status()["access"] is None
    finally:
        desk.service.close()


def test_an_old_or_unknown_answer_gives_nothing(desk):
    assert desk.service.answer_consent("nope", allow=True, input=True, scope="session")["ok"] is False
    thread, box = desk.call_in_thread("s1", {"action": "observe"})
    consent = desk.wait_for(lambda status: status["consent"])
    assert desk.service.answer_consent(consent["id"], allow=True, scope="forever")["ok"] is False
    desk.service.answer_consent(consent["id"], allow=False)
    thread.join(10)
    # The same answer sent again after the question closed.
    assert desk.service.answer_consent(consent["id"], allow=True, input=True, scope="session")["ok"] is False
    assert desk.service.status()["access"] is None


def test_nobody_at_the_window_means_no_question(desk):
    result = desk.service.call("s1", {"action": "observe"}, attended=lambda: False)
    assert result["error"] == "nobody_to_ask"
    assert desk.service.status()["consent"] is None


def test_one_question_at_a_time_and_one_holder(desk):
    first, box = desk.call_in_thread("s1", {"action": "observe"})
    consent = desk.wait_for(lambda status: status["consent"])
    assert desk.service.call("s2", {"action": "observe"})["error"] == "waiting_for_person"
    desk.service.answer_consent(consent["id"], allow=True, scope="session")
    first.join(10)
    # s1 holds the screen: s2 is told so, and the person is not asked.
    assert desk.service.call("s2", {"action": "observe"})["error"] == "computer_busy"
    assert desk.service.status()["consent"] is None


def test_a_stopped_turn_ends_the_wait(desk):
    stop = threading.Event()
    thread, box = desk.call_in_thread("s1", {"action": "observe"}, cancelled=stop.is_set)
    desk.wait_for(lambda status: status["consent"])
    stop.set()
    thread.join(10)
    assert box["result"]["error"] == "cancelled"
    assert desk.service.status()["consent"] is None


# -- the question about a program -----------------------------------------------------


def _control(desk, session="s1", scope="session"):
    desk.grant(session, {"action": "click", "observation_id": "x", "x": 1, "y": 1}, input=True, scope=scope)


def _type(desk, text, session="s1"):
    seen = desk.service.call(session, {"action": "observe"})
    return desk.service.call(session, {"action": "type", "observation_id": seen["observation_id"], "text": text})


def test_a_program_is_asked_about_and_nothing_is_typed_before_the_answer(desk, tmp_path):
    _control(desk)
    desk.front("app", NOTEPAD, "notepad.exe")
    seen = desk.service.call("s1", {"action": "observe"})
    thread, box = desk.call_in_thread("s1", {"action": "type", "observation_id": seen["observation_id"], "text": "hello"})
    request = desk.wait_for(lambda status: (status["access"] or {}).get("app_request"))
    assert request == {"app": NOTEPAD, "name": "notepad.exe"}
    assert desk.service.status()["access"]["paused"] is True
    assert _sent(tmp_path) == []

    assert desk.service.answer_app(NOTEPAD, "session") == {"ok": True}
    thread.join(10)
    assert box["result"]["app_allowed"] == "notepad.exe" and box["result"]["input_dispatched"] is False
    assert _sent(tmp_path) == []  # the call that raised the question types nothing

    assert _type(desk, "hello")["input_dispatched"] is True
    assert [entry["text"] for entry in _sent(tmp_path)] == ["hello"]
    assert desk.service.apps.list() == []  # "this session" is not kept
    assert any(change.get("action") == "answer_app" and change["app"] == "notepad.exe" for _, change in desk.changes)


def test_always_is_kept_and_sent_with_the_next_grant(desk, tmp_path):
    _control(desk)
    desk.front("app", NOTEPAD, "notepad.exe")
    seen = desk.service.call("s1", {"action": "observe"})
    thread, box = desk.call_in_thread("s1", {"action": "type", "observation_id": seen["observation_id"], "text": "a"})
    desk.wait_for(lambda status: (status["access"] or {}).get("app_request"))
    desk.service.answer_app(NOTEPAD, "always")
    thread.join(10)
    assert json.loads((tmp_path / "computer-use-apps.json").read_text())["apps"] == [NOTEPAD]
    desk.service.stop()
    desk.service.close()

    later = Service(tmp_path)  # the app was started again
    try:
        later.front("app", NOTEPAD, "notepad.exe")
        _control(later, "s9")
        assert _type(later, "b", "s9")["input_dispatched"] is True  # not asked again
        assert later.service.status()["apps"] == [NOTEPAD]
        assert later.service.forget_app(NOTEPAD)["apps"] == []
    finally:
        later.service.close()


def test_a_denied_program_is_refused_and_not_asked_twice(desk, tmp_path):
    _control(desk)
    desk.front("app", NOTEPAD, "notepad.exe")
    seen = desk.service.call("s1", {"action": "observe"})
    thread, box = desk.call_in_thread("s1", {"action": "type", "observation_id": seen["observation_id"], "text": "a"})
    desk.wait_for(lambda status: (status["access"] or {}).get("app_request"))
    desk.service.answer_app(NOTEPAD, "deny")
    thread.join(10)
    assert box["result"]["error"] == "app_denied"
    assert _type(desk, "a")["error"] == "app_denied"
    assert desk.service.status()["access"]["app_request"] is None
    assert _sent(tmp_path) == []


def test_an_unanswered_program_question_stays_open(desk, tmp_path):
    _control(desk)
    desk.front("app", NOTEPAD, "notepad.exe")
    assert _type(desk, "a")["error"] == "app_not_approved"
    assert desk.service.status()["access"]["app_request"]["app"] == NOTEPAD
    # A late yes still counts, and input stayed paused until then.
    assert _type(desk, "a")["error"] == "waiting_for_person"
    desk.service.answer_app(NOTEPAD, "session")
    assert _type(desk, "a")["input_dispatched"] is True
    assert len(_sent(tmp_path)) == 1


def test_an_answer_about_another_program_is_refused(desk):
    _control(desk)
    assert desk.service.answer_app(NOTEPAD, "always")["ok"] is False
    assert desk.service.answer_app(NOTEPAD, "maybe")["ok"] is False
    assert desk.service.apps.list() == []


@pytest.mark.parametrize("kind,code", [
    ("command", "command_window"), ("elevated", "administrator_window"), ("controller", "controlling_app"),
])
def test_refused_windows_reach_the_agent_and_never_the_person(desk, tmp_path, kind, code):
    _control(desk)
    desk.front(kind, "c:\\x.exe", "x.exe")
    assert _type(desk, "a")["error"] == code
    status = desk.service.status()
    assert status["access"]["app_request"] is None and status["consent"] is None
    assert _sent(tmp_path) == []


def test_the_start_menu_and_taskbar_need_no_question(desk, tmp_path):
    _control(desk)
    desk.front("launcher")
    assert _type(desk, "notepad")["input_dispatched"] is True
    assert len(_sent(tmp_path)) == 1


# -- pauses ---------------------------------------------------------------------------


def test_an_open_question_anywhere_pauses_input_but_not_looking(desk, tmp_path):
    _control(desk)
    desk.front("launcher")
    desk.questions = True
    seen = desk.service.call("s1", {"action": "observe"})
    assert "observation_id" in seen
    assert desk.service.call("s1", {"action": "type", "observation_id": seen["observation_id"], "text": "a"})["error"] == "waiting_for_person"
    assert desk.service.status()["access"]["paused"] is True
    desk.questions = False
    assert desk.service.status()["access"]["paused"] is False
    assert _type(desk, "a")["input_dispatched"] is True
    assert len(_sent(tmp_path)) == 1


def test_the_window_pauses_input_while_settings_are_open(desk, monkeypatch):
    _control(desk)
    desk.front("launcher")
    assert desk.service.hold("settings-1")["paused"] is True
    assert _type(desk, "a")["error"] == "waiting_for_person"
    assert desk.service.release("settings-1")["paused"] is False
    assert _type(desk, "a")["input_dispatched"] is True
    # A window that went away without saying so: the pause ends by itself.
    desk.service.hold("settings-2")
    monkeypatch.setattr(cu, "HOLD_SECONDS", 0.0)
    desk.service.hold("settings-2")
    time.sleep(0.05)
    assert desk.service.sync_pause() is False
    assert desk.service.hold("")["ok"] is False


def test_a_consent_question_pauses_the_conversation_that_holds_the_screen(desk, tmp_path, monkeypatch):
    _control(desk)
    desk.front("launcher")
    desk.service.revoke("s1")  # s1 lets go, so s2's question can be raised...
    _control(desk, "s2")
    seen = desk.service.call("s2", {"action": "observe"})
    desk.service._consent = {"id": "q", "session_id": "s3", "agent": "", "input": False, "answered": threading.Event(), "refusal": None}
    assert desk.service.call("s2", {"action": "type", "observation_id": seen["observation_id"], "text": "a"})["error"] == "waiting_for_person"
    desk.service._consent = None
    assert _type(desk, "a", "s2")["input_dispatched"] is True


def test_a_failing_question_check_pauses(desk):
    _control(desk)
    desk.front("launcher")

    def broken():
        raise RuntimeError("store unreadable")

    desk.service._questions_open = broken
    assert _type(desk, "a")["error"] == "waiting_for_person"


# -- endings --------------------------------------------------------------------------


def test_stop_ends_access_and_any_open_question(desk):
    desk.grant("s1", {"action": "observe"}, scope="session")
    assert desk.service.image_for("s1") is not None
    desk.service.stop()
    status = desk.service.status()
    assert status["access"] is None and status["ended"] == {"session_id": "s1", "reason": "stopped"}
    assert desk.service.image_for("s1") is None
    assert desk.service.call("s1", {"action": "observe"}, attended=lambda: False)["error"] == "nobody_to_ask"

    thread, box = desk.call_in_thread("s2", {"action": "observe"})
    desk.wait_for(lambda status: status["consent"])
    desk.service.stop()
    thread.join(10)
    assert box["result"]["error"] == "consent_denied"


def test_access_for_one_turn_ends_with_the_turn_that_used_it(desk):
    desk.grant("s1", {"action": "observe"}, scope="turn")
    desk.service.turn_finished("s1")
    status = desk.service.status()
    assert status["access"] is None and status["ended"] == {"session_id": "s1", "reason": "task_finished"}
    assert desk.service.image_for("s1") is None
    assert ("s1", {"action": "ended", "reason": "task_finished"}) in desk.changes


def test_access_for_one_turn_ends_with_the_turn_even_when_every_call_was_refused(desk):
    # Seen in the desktop app: the person allowed "this turn", the model's calls were all
    # refused, the turn ended, and the strip still said the agent could view the screen.
    result, answer, _ = desk.grant("s1", {"action": "type", "observation_id": "obs_" + "0" * 32, "text": "x"}, input=True, scope="turn")
    assert answer == {"ok": True} and "error" in result
    assert desk.service.status()["access"]["scope"] == "turn"
    desk.service.turn_finished("s1")
    status = desk.service.status()
    assert status["access"] is None and status["ended"] == {"session_id": "s1", "reason": "task_finished"}
    again = desk.service.call("s1", {"action": "observe"}, attended=lambda: False)
    assert again["error"] == "nobody_to_ask"  # access is gone: it would have to be asked for again


def test_access_for_the_session_survives_a_turn_and_ends_when_it_is_closed(desk):
    desk.grant("s1", {"action": "observe"}, scope="session")
    desk.service.turn_finished("s1")
    assert desk.service.status()["access"]["scope"] == "session"
    assert desk.service.call("s1", {"action": "observe"})["observation_id"]  # no new question
    desk.service.revoke("s1")
    status = desk.service.status()
    assert status["access"] is None and status["ended"]["reason"] == "stopped"


def test_an_ending_the_helper_makes_itself_is_shown(desk):
    desk.grant("s1", {"action": "observe"}, scope="session")
    desk.service._helper.request("test_end", {"reason": "emergency_stop"})
    status = desk.service.status()
    assert status["access"] is None and status["ended"] == {"session_id": "s1", "reason": "emergency_stop"}
    assert desk.service.image_for("s1") is None


def test_a_helper_that_stops_takes_access_with_it_and_is_started_again(desk):
    desk.grant("s1", {"action": "observe"}, scope="session")
    desk.questions = True
    desk.service.sync_pause()
    with pytest.raises(HelperError):
        desk.service._helper.request("test_exit", timeout=5)
    assert desk.service.status()["access"] is None
    # The new helper knows nothing: no access, and the pause is sent again.
    thread, box = desk.call_in_thread("s1", {"action": "click", "observation_id": "x", "x": 1, "y": 1})
    consent = desk.wait_for(lambda status: status["consent"])
    desk.service.answer_consent(consent["id"], allow=True, input=True, scope="session")
    thread.join(10)
    assert box["result"]["error"] == "waiting_for_person"


def test_a_helper_of_another_version_is_not_used(tmp_path, monkeypatch):
    monkeypatch.setenv("FAKE_HELPER_PROTOCOL", "2")
    desk = Service(tmp_path)
    assert desk.service.call("s1", {"action": "observe"})["error"] == "helper_mismatch"
    assert not desk.service._helper.running()


def test_a_helper_that_cannot_start_is_reported(tmp_path):
    desk = Service(tmp_path, helper=str(tmp_path / "missing.exe"))
    assert desk.service.call("s1", {"action": "observe"})["error"] == "helper_missing"


# -- the screenshot -------------------------------------------------------------------


def _history(marker):
    return [
        {"role": "user", "content": "look"},
        {"role": "assistant", "content": None, "tool_calls": [{"id": "a"}, {"id": "b"}]},
        {"role": "tool", "tool_call_id": "a", "content": json.dumps({"screenshot": marker})},
        {"role": "tool", "tool_call_id": "b", "content": "{}"},
        {"role": "assistant", "content": "seen"},
    ]


def test_the_screenshot_follows_the_results_of_its_step():
    image = {"marker": "shot_1", "mime": "image/jpeg", "base64": "QUJD"}
    out = with_tool_image(_history("shot_1"), image, vision=True)
    assert [message["role"] for message in out] == ["user", "assistant", "tool", "tool", "user", "assistant"]
    assert out[4]["content"][1] == {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,QUJD"}}
    blind = with_tool_image(_history("shot_1"), image, vision=False)
    assert "QUJD" not in json.dumps(blind) and "not viewable" in blind[4]["content"][0]["text"]
    assert with_tool_image(_history("shot_other"), image, vision=True) == _history("shot_other")
    assert with_tool_image(_history("shot_1"), None, vision=True) == _history("shot_1")


def test_only_the_newest_screenshot_is_kept_and_it_expires(desk, monkeypatch):
    first, _, _ = desk.grant("s1", {"action": "observe"}, scope="session")
    second = desk.service.call("s1", {"action": "observe"})
    assert desk.service.image_for("s1")["marker"] == second["screenshot"] != first["screenshot"]
    assert desk.service.image_for("other") is None
    monkeypatch.setattr(cu, "IMAGE_SECONDS", -1)
    assert desk.service.image_for("s1") is None
    assert "s1" not in desk.service._images


def test_a_pause_keeps_the_screenshot_and_a_new_grant_drops_it(desk):
    desk.grant("s1", {"action": "observe"}, scope="session")
    desk.service.hold("settings")
    desk.service.release("settings")
    assert desk.service.image_for("s1") is not None
    thread, box = desk.call_in_thread("s1", {"action": "click", "observation_id": "x", "x": 1, "y": 1})
    consent = desk.wait_for(lambda status: status["consent"])
    desk.service.answer_consent(consent["id"], allow=True, input=True, scope="session")
    thread.join(10)
    assert desk.service.image_for("s1") is None


# -- permissions ----------------------------------------------------------------------


@pytest.mark.parametrize("mode", [Mode.INTERACTIVE, Mode.AUTO_APPROVE, Mode.BYPASS_APPROVALS, Mode.DANGEROUSLY_BYPASS_APPROVALS])
def test_no_mode_approves_or_asks_for_the_tool(tmp_path, mode):
    decision = PermissionEngine(workspace_root=tmp_path, mode=mode).evaluate(COMPUTER_USE_TOOL, {"action": "type", "text": "x"})
    # The call runs and the tool itself asks the person: no card, so no reviewer and no bypass.
    assert decision.allowed and not decision.needs_user
    assert "person in the desktop app" in decision.reason


@pytest.mark.parametrize("mode", [Mode.DISCUSS, Mode.PLAN])
def test_read_only_modes_refuse_the_tool(tmp_path, mode):
    decision = PermissionEngine(workspace_root=tmp_path, mode=mode).evaluate(COMPUTER_USE_TOOL, {"action": "observe"})
    assert not decision.allowed and not decision.needs_user


def test_what_is_on_the_screen_counts_as_outside_content():
    from coworker.review_facts import is_external_read

    assert is_external_read(COMPUTER_USE_TOOL, {"action": "observe"})


# -- the server -----------------------------------------------------------------------


class Model(ProviderClient):
    """Returns queued replies and keeps what it was sent."""

    def __init__(self, turns, vision=True):
        self.turns, self.vision, self.requests = list(turns), vision, []

    def complete(self, *, model, messages, tools=None, **settings):
        if messages and messages[0].get("content") == SessionManager._AUTOTITLE_PROMPT:
            return AssistantTurn(text="Title", finish_reason="stop")
        self.requests.append({"messages": json.loads(json.dumps(messages)), "tools": [t["function"]["name"] for t in tools or []]})
        return self.turns.pop(0)

    def capabilities(self, model):
        return ModelCapabilities(vision=self.vision)


def _calls(*actions):
    return [
        AssistantTurn(tool_calls=[ToolCall(id=f"call_{n}", name=COMPUTER_USE_TOOL, arguments=arguments)], finish_reason="tool_calls")
        for n, arguments in enumerate(actions)
    ]


def _server(tmp_path, turns, *, on=True, vision=True, desktop_app=True, consent_wait=5.0):
    model = Model(turns, vision)
    manager = SessionManager(workspace=tmp_path, provider=model)
    manager.computer_use.close()
    manager.computer_use = ComputerUse(
        state_dir=tmp_path, enabled=manager.computer_use_enabled, questions_open=manager._questions_open,
        notify=manager._computer_use_changed, record=manager._audit_computer_use,
        helper=FAKE, desktop_app=desktop_app, consent_wait=consent_wait,
    )
    client = TestClient(create_app(manager))
    if on:
        assert client.post("/v1/settings/computer-use", json={"computer_use": True}).json()["ok"] is True
    return client, manager, model


def _answer_when_asked(client, body, seen=None):
    """Answer the consent question from another thread, as the window does."""

    def run():
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            consent = client.get("/v1/computer-use").json()["consent"]
            if consent:
                if seen is not None:
                    seen.append(consent)
                client.post("/v1/computer-use/consent", json={"id": consent["id"], **body})
                return
            time.sleep(0.02)

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return thread


def _turn(ws, text="look at my screen"):
    ws.send_json({"type": "user_message", "text": text})
    events = []
    while True:
        event = ws.receive_json()
        events.append(event)
        if event["type"] == "turn_done":
            return events


def test_a_turn_looks_at_the_screen_after_the_person_agrees(tmp_path):
    turns = [*_calls({"action": "observe"}), AssistantTurn(text="I see it", finish_reason="stop"), AssistantTurn(text="bye", finish_reason="stop")]
    client, manager, model = _server(tmp_path, turns)
    seen: list = []
    try:
        with client.websocket_connect("/ws/session/s1") as ws:
            assert ws.receive_json()["type"] == "ready"
            answering = _answer_when_asked(client, {"allow": True, "input": False, "scope": "turn"}, seen)
            events = _turn(ws)
            answering.join(10)
            assert seen and seen[0]["session_id"] == "s1"
            # The tool's own question is the only one: no approval card was raised.
            assert "permission_required" not in [event["type"] for event in events]
            assert COMPUTER_USE_TOOL in model.requests[0]["tools"]

            sent = model.requests[1]["messages"]
            tool_at = next(i for i, message in enumerate(sent) if message["role"] == "tool")
            marker = json.loads(sent[tool_at]["content"])["screenshot"]
            picture = sent[tool_at + 1]
            assert picture["role"] == "user" and marker in picture["content"][0]["text"]
            assert picture["content"][1]["image_url"]["url"] == "data:image/jpeg;base64,RkFLRVNDUkVFTg=="

            # Access for one turn ended with it, and the picture went with it.
            status = client.get("/v1/computer-use").json()
            assert status["access"] is None and status["ended"]["reason"] == "task_finished"
            _turn(ws, "thanks")
            assert "RkFLRVNDUkVFTg" not in json.dumps(model.requests[2]["messages"])

        # Nothing of the picture is in the saved conversation.
        saved = json.dumps(manager.session_store.load("s1").messages)
        assert "RkFLRVNDUkVFTg" not in saved and "shot_" in saved
        stages = [entry for entry in manager.audit_store.list(session_id="s1") if entry.get("stage") == "computer_use"]
        assert {entry["status"] for entry in stages} >= {"enable", "ended"}
    finally:
        manager.computer_use.close()


def test_the_question_is_asked_when_another_conversation_is_on_screen(tmp_path):
    # Seen in the desktop app: the person asked, then opened another conversation. The
    # question is shown for the whole app, so an open window is enough.
    turns = [*_calls({"action": "observe"}), AssistantTurn(text="first", finish_reason="stop"),
             *_calls({"action": "observe"}), AssistantTurn(text="second", finish_reason="stop")]
    client, manager, model = _server(tmp_path, turns)
    manager.has_session_clients = lambda _session: False  # this conversation is not on screen
    try:
        with client.websocket_connect("/ws/session/s1") as ws:
            ws.receive_json()
            _turn(ws)  # no window is listening for app events: nobody can be asked
            refused = next(m for m in model.requests[1]["messages"] if m["role"] == "tool")
            assert json.loads(refused["content"])["error"] == "nobody_to_ask"
            with client.websocket_connect("/ws/events"):
                answering = _answer_when_asked(client, {"allow": True, "input": False, "scope": "turn"})
                _turn(ws, "look again")
                answering.join(10)
            results = [json.loads(m["content"]) for m in model.requests[3]["messages"] if m["role"] == "tool"]
            assert results[-1]["observation_id"].startswith("obs_")
    finally:
        manager.computer_use.close()


def test_an_unanswered_question_leaves_a_note_in_the_inbox_and_names_its_conversation(tmp_path):
    turns = [*_calls({"action": "click", "observation_id": "obs_" + "0" * 32, "x": 1, "y": 1}), AssistantTurn(text="waiting", finish_reason="stop")]
    client, manager, model = _server(tmp_path, turns, consent_wait=0.6)
    try:
        with client.websocket_connect("/ws/session/s1") as ws:
            ws.receive_json()
            ws.send_json({"type": "user_message", "text": "type for me"})
            deadline = time.monotonic() + 10
            while not client.get("/v1/computer-use").json()["consent"]:
                assert time.monotonic() < deadline
                time.sleep(0.02)
            asked = client.get("/v1/computer-use").json()["consent"]
            # The window can say which conversation asks, and open it.
            assert asked["session_id"] == "s1" and "session_title" in asked and asked["session_agent"]
            while ws.receive_json()["type"] != "turn_done":
                pass
        result = next(m for m in model.requests[1]["messages"] if m["role"] == "tool")
        assert json.loads(result["content"])["error"] == "consent_not_answered"
        notes = [item for item in manager.inbox.pending("s1") if item.kind == "notification"]
        assert len(notes) == 1 and "asked to control your computer and got no answer" in notes[0].title
        assert "Open the conversation" in notes[0].body
        # A note is not a question: it never pauses an agent's clicks and typing.
        manager._running_sessions.add("s1")
        assert manager._questions_open() is False
        manager.inbox.add("s1", "approval", "a real question")
        assert manager._questions_open() is True
        # Nothing was given.
        assert client.get("/v1/computer-use").json()["access"] is None
    finally:
        manager._running_sessions.discard("s1")
        manager.computer_use.close()


def test_a_turn_that_fails_says_so_when_its_access_ends(tmp_path):
    # The model looks, then the provider breaks: access given for the turn ends, and the
    # notice says the turn failed, not that it finished.
    turns = _calls({"action": "observe"})  # nothing queued after it: the next model call raises
    client, manager, _ = _server(tmp_path, turns)
    try:
        with client.websocket_connect("/ws/session/s1") as ws:
            ws.receive_json()
            seen = _answer_when_asked(client, {"allow": True, "input": False, "scope": "turn"})
            events = _turn(ws, "look")
            seen.join(10)
        assert any(event["type"] == "error" for event in events)
        status = client.get("/v1/computer-use").json()
        assert status["access"] is None and status["ended"]["reason"] == "task_failed"
        # The next turn starts clean.
        assert "s1" not in manager._failed_turns
    finally:
        manager.computer_use.close()


def test_the_installed_app_finds_the_helper_next_to_its_server(tmp_path, monkeypatch):
    # The installer puts both programs in <install>\\sidecar (packaging/build_windows.ps1).
    sidecar = tmp_path / "sidecar"
    sidecar.mkdir()
    monkeypatch.delenv(cu.HELPER_ENV, raising=False)
    monkeypatch.setattr(cu.sys, "executable", str(sidecar / "openworker-server.exe"))
    assert cu.helper_path() is None  # not shipped: computer use is shown as not available
    (sidecar / cu.HELPER_FILE).write_bytes(b"")
    assert cu.helper_path() == (sidecar / cu.HELPER_FILE).resolve()
    # A path named by the person wins, and a wrong one is not replaced by the shipped helper.
    monkeypatch.setenv(cu.HELPER_ENV, str(tmp_path / "missing.exe"))
    assert cu.helper_path() is None


def test_a_model_without_vision_gets_words_instead_of_the_picture(tmp_path):
    turns = [*_calls({"action": "observe"}), AssistantTurn(text="ok", finish_reason="stop")]
    client, manager, model = _server(tmp_path, turns, vision=False)
    try:
        with client.websocket_connect("/ws/session/s1") as ws:
            ws.receive_json()
            answering = _answer_when_asked(client, {"allow": True, "scope": "turn"})
            _turn(ws)
            answering.join(10)
        sent = json.dumps(model.requests[1]["messages"])
        assert "RkFLRVNDUkVFTg" not in sent and "not viewable by this model" in sent
    finally:
        manager.computer_use.close()


def test_full_access_mode_still_needs_the_person(tmp_path):
    turns = [*_calls({"action": "observe"}), AssistantTurn(text="refused", finish_reason="stop")]
    client, manager, model = _server(tmp_path, turns)
    try:
        with client.websocket_connect("/ws/session/s1") as ws:
            ws.receive_json()
            ws.send_json({"type": "set_mode", "mode": "bypass-approvals"})
            answering = _answer_when_asked(client, {"allow": False})
            _turn(ws)
            answering.join(10)
        result = next(message for message in model.requests[1]["messages"] if message["role"] == "tool")
        assert json.loads(result["content"])["error"] == "consent_denied"
        assert client.get("/v1/computer-use").json()["access"] is None
    finally:
        manager.computer_use.close()


def test_stop_during_the_question_ends_the_turn_without_access(tmp_path):
    turns = [*_calls({"action": "observe"}), AssistantTurn(text="unused", finish_reason="stop")]
    client, manager, model = _server(tmp_path, turns)
    try:
        with client.websocket_connect("/ws/session/s1") as ws:
            ws.receive_json()
            ws.send_json({"type": "user_message", "text": "look"})
            deadline = time.monotonic() + 10
            while not client.get("/v1/computer-use").json()["consent"]:
                assert time.monotonic() < deadline
                time.sleep(0.02)
            ws.send_json({"type": "interrupt"})
            while ws.receive_json()["type"] != "turn_done":
                pass
        status = client.get("/v1/computer-use").json()
        assert status["consent"] is None and status["access"] is None
    finally:
        manager.computer_use.close()


def test_the_tool_is_listed_only_when_switched_on_and_offered(tmp_path):
    for options in ({"on": False}, {"desktop_app": False, "on": False}):
        client, manager, model = _server(tmp_path / str(len(options)), [AssistantTurn(text="hi", finish_reason="stop")], **options)
        try:
            (tmp_path / str(len(options))).mkdir(exist_ok=True)
            with client.websocket_connect("/ws/session/s1") as ws:
                ws.receive_json()
                _turn(ws, "hello")
            assert COMPUTER_USE_TOOL not in model.requests[0]["tools"]
        finally:
            manager.computer_use.close()


def test_switching_off_takes_the_tool_from_an_open_conversation(tmp_path):
    turns = [AssistantTurn(text="one", finish_reason="stop"), AssistantTurn(text="two", finish_reason="stop"), AssistantTurn(text="three", finish_reason="stop")]
    client, manager, model = _server(tmp_path, turns)
    try:
        with client.websocket_connect("/ws/session/s1") as ws:
            ws.receive_json()
            _turn(ws, "hello")
            assert COMPUTER_USE_TOOL in model.requests[0]["tools"]
            assert client.post("/v1/settings/computer-use", json={"computer_use": False}).json()["ok"] is True
            _turn(ws, "again")
            assert COMPUTER_USE_TOOL not in model.requests[1]["tools"]
            assert client.post("/v1/settings/computer-use", json={"computer_use": True}).json()["ok"] is True
            _turn(ws, "and again")
            assert COMPUTER_USE_TOOL in model.requests[2]["tools"]
    finally:
        manager.computer_use.close()


def test_the_settings_switch(tmp_path):
    client, manager, model = _server(tmp_path, [], on=False)
    try:
        assert client.get("/v1/settings").json()["computer_use"] is False
        assert client.get("/v1/computer-use").json()["enabled"] is False
        answer = client.post("/v1/settings/computer-use", json={"computer_use": True}).json()
        assert answer["ok"] and answer["computer_use"]["enabled"] is True
        assert client.get("/v1/settings").json()["computer_use"] is True
        assert any(entry.get("stage") == "computer_use_changed" and entry["status"] == "raised" for entry in manager.audit_store.list())
        assert client.post("/v1/settings/computer-use", json={"computer_use": False}).json()["computer_use"]["enabled"] is False
    finally:
        manager.computer_use.close()

    elsewhere, other, _ = _server(tmp_path / "b", [], on=False, desktop_app=False)
    answer = elsewhere.post("/v1/settings/computer-use", json={"computer_use": True}).json()
    assert answer["ok"] is False and "desktop app" in answer["error"]
    assert elsewhere.get("/v1/settings").json()["computer_use"] is False


def test_switching_it_off_ends_access(tmp_path):
    client, manager, model = _server(tmp_path, [])
    try:
        made = Service.__new__(Service)
        made.service = manager.computer_use
        made.grant("s1", {"action": "observe"}, scope="session")
        assert client.get("/v1/computer-use").json()["access"]["session_id"] == "s1"
        client.post("/v1/settings/computer-use", json={"computer_use": False})
        status = client.get("/v1/computer-use").json()
        assert status["access"] is None and status["ended"]["reason"] == "stopped"
    finally:
        manager.computer_use.close()


def test_the_window_routes(tmp_path):
    client, manager, model = _server(tmp_path, [])
    try:
        made = Service.__new__(Service)
        made.service = manager.computer_use
        made.grant("s1", {"action": "click", "observation_id": "x", "x": 1, "y": 1}, input=True, scope="session")
        assert client.post("/v1/computer-use/consent", json={"id": "x", "allow": True}).json()["ok"] is False
        assert client.post("/v1/computer-use/app", json={"app": NOTEPAD, "answer": "always"}).json()["ok"] is False
        held = client.post("/v1/computer-use/hold", json={"token": "settings"}).json()
        assert held["paused"] is True
        assert client.get("/v1/computer-use").json()["access"]["paused"] is True
        assert client.post("/v1/computer-use/hold", json={"token": "settings", "release": True}).json()["paused"] is False
        stopped = client.post("/v1/computer-use/stop").json()
        assert stopped["ok"] and stopped["computer_use"]["access"] is None
    finally:
        manager.computer_use.close()


def test_deleting_the_conversation_ends_its_access(tmp_path):
    client, manager, model = _server(tmp_path, [])
    try:
        made = Service.__new__(Service)
        made.service = manager.computer_use
        made.grant("gone", {"action": "observe"}, scope="session")
        manager.delete_session("gone")
        assert manager.computer_use.status()["access"] is None
    finally:
        manager.computer_use.close()


def test_only_a_question_in_a_running_conversation_pauses(tmp_path):
    client, manager, model = _server(tmp_path, [])
    try:
        from coworker.inbox import KIND_APPROVAL

        manager.inbox.add("old", KIND_APPROVAL, "left over")
        assert manager._questions_open() is False
        manager._running_sessions.add("old")
        assert manager._questions_open() is True
    finally:
        manager.computer_use.close()


def test_a_subagent_does_not_inherit_the_tool():
    import inspect

    from coworker.tools import agent_tasks

    assert '"computer_use"' in inspect.getsource(agent_tasks)


# -- the real helper program ----------------------------------------------------------

REAL = os.environ.get("OPENWORKER_REAL_COMPUTER_HELPER", "")
real = pytest.mark.skipif(not (REAL and sys.platform == "win32"), reason="needs OPENWORKER_REAL_COMPUTER_HELPER on Windows")


@real
def test_the_real_helper_speaks_the_same_lines():
    helper = Helper(REAL)
    try:
        assert helper.request("control", {"session": "s", "request": {"action": "status"}})["response"] == {"enabled": False, "reason": "not_enabled"}
        assert helper.descriptor["qualified_name"] == "computer.use"
        state = helper.request("state", {"session": "s"})
        assert state["images_allowed"] is False and state["ended"] == []
        with pytest.raises(HelperError) as refused:
            helper.request("call", {"session": "s", "turn": "", "call": "c", "arguments": {"action": "observe"}})
        assert refused.value.code == "computer_access_disabled"
        assert helper.request("control", {"session": cu.APP_SESSION, "request": {"action": "hold"}})["response"] == {"paused": True}
        assert helper.request("control", {"session": cu.APP_SESSION, "request": {"action": "release"}})["response"] == {"paused": False}
    finally:
        helper.close()
    assert not helper.running()


@real
def test_the_service_on_the_real_helper_refuses_without_the_person(tmp_path):
    desk = Service(tmp_path, helper=REAL)
    try:
        assert desk.service.call("s", {"action": "observe"}, attended=lambda: False)["error"] == "nobody_to_ask"
        assert desk.service.status()["access"] is None
    finally:
        desk.service.close()
