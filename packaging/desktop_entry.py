"""Standalone Windows Desktop entrypoint for WeCoWorker.exe.

Starts the bundled FastAPI + WeCoWorker GUI server on loopback (default 18765,
or next free port) and opens a native frameless desktop window via Microsoft Edge
App Mode (built into Windows 10/11) or Chrome App Mode, with browser fallback.
"""

from __future__ import annotations

import os
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from pathlib import Path


def _app_data_dir() -> Path:
    base = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "WeCoWorker"
    base.mkdir(parents=True, exist_ok=True)
    return base


def _redirect_stdio() -> None:
    """When frozen with console=False, sys.stdout/stderr are None and uvicorn crashes."""
    log_path = _app_data_dir() / "wecoworker-desktop.log"
    if sys.stdout is None or sys.stderr is None:
        fh = open(log_path, "a", encoding="utf-8", buffering=1)
        if sys.stdout is None:
            sys.stdout = fh
        if sys.stderr is None:
            sys.stderr = fh


def _pick_port(preferred: int = 18765) -> int:
    for port in [preferred, *range(preferred + 1, preferred + 50)]:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _port_listening(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.3)
        return s.connect_ex(("127.0.0.1", port)) == 0


def _find_chromium_app_browser() -> str | None:
    candidates = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    for p in candidates:
        if os.path.isfile(p):
            return p
    return shutil.which("msedge") or shutil.which("chrome")


def _launch_desktop_window(url: str) -> subprocess.Popen | None:
    browser = _find_chromium_app_browser()
    if browser:
        profile_dir = _app_data_dir() / "WebViewProfile"
        profile_dir.mkdir(parents=True, exist_ok=True)
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            return subprocess.Popen(
                [
                    browser,
                    f"--app={url}",
                    "--window-size=1360,880",
                    f"--user-data-dir={profile_dir}",
                    "--no-first-run",
                    "--no-default-browser-check",
                ],
                creationflags=flags,
            )
        except Exception:
            pass
    webbrowser.open(url)
    return None


def main() -> None:
    os.environ.setdefault("CRYPTOGRAPHY_OPENSSL_NO_LEGACY", "1")
    from coworker.sandbox.launch import maybe_run_runner

    maybe_run_runner(sys.argv[1:])
    _redirect_stdio()

    port_file = _app_data_dir() / "desktop-port.txt"
    if port_file.is_file():
        try:
            existing_port = int(port_file.read_text(encoding="utf-8").strip())
            if _port_listening(existing_port):
                _launch_desktop_window(f"http://127.0.0.1:{existing_port}/")
                return
        except Exception:
            pass

    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        gui_dir = Path(meipass) / "gui_dist"
    else:
        gui_dir = Path(__file__).resolve().parent.parent / "surfaces" / "gui" / "dist"

    port = _pick_port(18765)
    token = secrets.token_hex(32)
    os.environ["COWORKER_PORT"] = str(port)
    os.environ["COWORKER_API_TOKEN"] = token
    os.environ["COWORKER_SERVE_GUI_DIR"] = str(gui_dir)
    port_file.write_text(str(port), encoding="utf-8")

    import uvicorn
    from coworker.config import load_config
    from coworker.server.app import _WS_MAX_FRAME_BYTES
    from coworker.server.run import _ensure_ca_bundle, build_app

    _ensure_ca_bundle()
    cfg = load_config()
    workspace = str(Path.home() / "WeCoWorker")
    Path(workspace).mkdir(parents=True, exist_ok=True)

    app = build_app(workspace, cfg.model, cfg.mode)
    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=port,
        ws_max_size=_WS_MAX_FRAME_BYTES,
        log_level="warning",
    )
    server = uvicorn.Server(config)
    srv_thread = threading.Thread(target=server.run, daemon=True)
    srv_thread.start()

    url = f"http://127.0.0.1:{port}/"
    deadline = time.time() + 25.0
    while time.time() < deadline:
        if _port_listening(port):
            break
        time.sleep(0.15)

    if os.environ.get("COWORKER_NO_BROWSER") == "1":
        proc = None
    else:
        proc = _launch_desktop_window(url)
    try:
        if proc is not None:
            proc.wait()
            # Keep server alive briefly if browser handed off to an existing profile window.
            time.sleep(1.0)
            if proc.returncode == 0:
                srv_thread.join()
        else:
            srv_thread.join()
    except KeyboardInterrupt:
        pass
    finally:
        server.should_exit = True
        port_file.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
