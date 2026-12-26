"""A stand-in for `openworker-computer-helper` (OPE-486 tests). It speaks the same
lines and keeps the same rules for a grant, a pause and the question about a program,
and it never touches the screen. What it "sends" is written to the file named by
FAKE_HELPER_LOG, one JSON line per input, so a test can check that nothing was typed.

Extra request for tests only: `{"method":"test_front","kind":"app|command|launcher|elevated","app":path,"name":name}`
sets the window that input would reach.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time

LOG = os.environ.get("FAKE_HELPER_LOG", "")
ANSWER_WAIT = float(os.environ.get("FAKE_HELPER_ANSWER_WAIT", "2"))

lock = threading.Lock()
out_lock = threading.Lock()
lease = None  # dict: session, control, keep, expires, apps, denied, request, used, obs
holds: list[str] = []
ended: list[tuple[str, str]] = []
last_end = None
front = {"kind": "launcher", "app": "", "name": ""}
counter = 0


class Refused(Exception):
    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(code)
        self.code, self.message = code, message or code


def send(message: dict) -> None:
    with out_lock:
        sys.stdout.write(json.dumps(message) + "\n")
        sys.stdout.flush()


def end(reason: str) -> None:
    global lease, last_end
    if lease is not None:
        ended.append((lease["session"], reason))
        last_end = (lease["session"], reason)
        lease = None


def active(session: str) -> dict:
    if lease is not None and time.monotonic() >= lease["expires"]:
        end("expired")
    if lease is None or lease["session"] != session:
        raise Refused("computer_access_disabled", "Screen access is not enabled for this conversation.")
    return lease


def status(session: str, for_model: bool = False) -> dict:
    try:
        held = bool(holds)
        current = active(session)
    except Refused:
        reason = last_end[1] if last_end and last_end[0] == session else "not_enabled"
        return {"enabled": False, "reason": reason}
    out = {
        "enabled": True,
        "control": current["control"],
        "consent": "session" if current["keep"] else "turn",
        "remaining_seconds": int(current["expires"] - time.monotonic()),
        "scope": "primary_display",
        "stop_shortcut": "Ctrl+Alt+Escape",
        "paused": held or current["request"] is not None,
    }
    if not for_model:
        out["apps"] = list(current["apps"])
        if current["request"] is not None:
            out["app_request"] = {"app": current["request"][0], "name": current["request"][1]}
    return out


def control(session: str, request: dict) -> dict:
    global lease
    action = request.get("action")
    keeps = action in ("status", "hold", "release", "answer_app")
    record = None
    with lock:
        if action == "status":
            response = status(session)
        elif action == "hold":
            holds.append(session)
            response, record = {"paused": True}, {"action": "hold"}
        elif action == "release":
            if session in holds:
                holds.remove(session)
            response, record = {"paused": bool(holds)}, {"action": "release"}
        elif action == "answer_app":
            current = active(session)
            if current["request"] is None or current["request"][0] != request.get("app"):
                raise Refused("invalid_control", "The person is not being asked about that program")
            app = current["request"][0]
            current["request"] = None
            (current["apps"] if request.get("allow") else current["denied"]).append(app)
            response = status(session)
            record = {"action": "answer_app", "app": os.path.basename(app.replace("\\", "/")), "allow": bool(request.get("allow"))}
        elif action == "disable":
            if lease is not None and lease["session"] == session:
                end("stopped")
                ended.pop()
            response, record = {"enabled": False}, {"action": "disable"}
        elif action == "enable":
            if request.get("share_with_model") is not True or not isinstance(request.get("allow_input"), bool):
                raise Refused("invalid_control")
            seconds = request.get("duration_seconds", 300)
            if not isinstance(seconds, int) or not 60 <= seconds <= 86400:
                raise Refused("invalid_control", "duration")
            if request.get("scope", "turn") not in ("turn", "session"):
                raise Refused("invalid_control", "scope")
            name = request.get("agent")
            if "agent" in request and not (
                isinstance(name, str) and 0 < len(name.strip()) <= 40 and name.isprintable()
            ):
                raise Refused("invalid_control", "agent")
            if lease is not None and time.monotonic() >= lease["expires"]:
                end("expired")
            if lease is not None and lease["session"] != session:
                raise Refused("computer_busy", "Stop screen access in the other conversation first")
            lease = {
                "session": session,
                "control": request["allow_input"],
                "keep": request.get("scope") == "session",
                "expires": time.monotonic() + seconds,
                "apps": list(request.get("apps") or []),
                "denied": [],
                "request": None,
                "used": False,
                "obs": None,
            }
            response = status(session)
            record = {
                "action": "enable", "input": request["allow_input"], "duration_seconds": seconds,
                "scope": request.get("scope", "turn"), "enabled": True, "apps": len(lease["apps"]),
            }
        else:
            raise Refused("invalid_control")
    return {"response": response, "record": record, "keeps_images": keeps}


def call(ident: str, session: str, arguments: dict) -> None:
    global counter
    try:
        action = arguments.get("action")
        with lock:
            current = active(session)
            current["used"] = True
            if action == "observe":
                counter += 1
                current["obs"] = f"obs_{counter:032d}"
                send({"id": ident, "result": {
                    "output": {"observation_id": current["obs"], "width": 1280, "height": 720},
                    "images": [{"mime_type": "image/jpeg", "base64": "RkFLRVNDUkVFTg=="}],
                }})
                return
            if holds or current["request"] is not None:
                raise Refused("waiting_for_person", "The person is answering a question.")
            if not current["control"]:
                raise Refused("input_disabled", "This session permits observation only")
            if arguments.get("observation_id") != current["obs"]:
                raise Refused("stale_observation", "Observe again")
            kind, app, name = front["kind"], front["app"], front["name"]
            if kind == "command":
                raise Refused("command_window")
            if kind == "elevated":
                raise Refused("administrator_window")
            if kind == "controller":
                raise Refused("controlling_app")
            asked = False
            if kind == "app" and app not in current["apps"]:
                if app in current["denied"]:
                    raise Refused("app_denied")
                current["request"] = (app, name)
                asked = True
        if asked:
            send({"id": ident, "progress": {"message": f"Waiting for the person to allow {name}.", "data": {"app_request": {"app": app, "name": name}}}})
            deadline = time.monotonic() + ANSWER_WAIT
            while True:
                time.sleep(0.05)
                with lock:
                    current = active(session)
                    if app in current["apps"]:
                        send({"id": ident, "result": {"output": {"app_allowed": name, "input_dispatched": False}, "images": []}})
                        return
                    if app in current["denied"]:
                        raise Refused("app_denied")
                    if time.monotonic() >= deadline:
                        raise Refused("app_not_approved")
        with lock:
            active(session)["obs"] = None
            if LOG:
                with open(LOG, "a", encoding="utf-8") as log:
                    log.write(json.dumps({"session": session, **arguments}) + "\n")
        send({"id": ident, "result": {"output": {"input_dispatched": True}, "images": []}})
    except Refused as refusal:
        send({"id": ident, "error": {"code": refusal.code, "message": refusal.message}})


def answer(request: dict) -> dict:
    global front
    method = request.get("method")
    session = request.get("session", "")
    if method == "hello":
        return {"protocol": int(os.environ.get("FAKE_HELPER_PROTOCOL", "1")), "platform": "windows", "tool": {"qualified_name": "computer.use"}}
    if method == "control":
        return control(session, request.get("request") or {})
    if method == "test_front":
        with lock:
            front = {"kind": request.get("kind", "launcher"), "app": request.get("app", ""), "name": request.get("name", "")}
        return {}
    if method == "test_end":
        with lock:
            end(request.get("reason", "emergency_stop"))
        return {}
    if method == "turn_finished":
        with lock:
            try:
                current = active(session)
            except Refused:
                return {}
            completed = bool(request.get("completed"))
            if not current["keep"] and (not completed or (current["used"] and current["request"] is None)):
                end("task_finished" if completed else "task_failed")
        return {}
    if method == "revoke":
        with lock:
            if lease is not None and lease["session"] == session:
                end("stopped")
            while session in holds:
                holds.remove(session)
        return {}
    if method == "state":
        with lock:
            if lease is not None and time.monotonic() >= lease["expires"]:
                end("expired")
            drained = [{"session": s, "change": {"action": "ended", "reason": r}} for s, r in ended]
            ended.clear()
            allowed = lease is not None and lease["session"] == session
            return {"status": status(session, True), "images_allowed": allowed, "consent_covers_calls": allowed, "ended": drained}
    if method == "cancel":
        return {}
    raise Refused("unknown_method")


def main() -> None:
    for line in sys.stdin:
        if not line.strip():
            continue
        request = json.loads(line)
        ident = request.get("id")
        if request.get("method") == "test_exit":
            os._exit(3)
        if request.get("method") == "call":
            threading.Thread(target=call, args=(ident, request.get("session", ""), request.get("arguments") or {}), daemon=True).start()
            continue
        try:
            send({"id": ident, "result": answer(request)})
        except Refused as refusal:
            send({"id": ident, "error": {"code": refusal.code, "message": refusal.message}})


if __name__ == "__main__":
    main()
