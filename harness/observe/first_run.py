"""Try the installed private server and Python helper with two offline agents."""

import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from uuid import uuid4


def produce():
    from openworker import observe

    observe.init(
        project="shop", service="support", capture_content=True, tools_complete=True
    )
    try:

        @observe.tool
        def issue_refund():
            return "Issued R-100"

        @observe.agent(name="billing")
        def chat(message):
            if message == "Refund my order":
                return "Please confirm the refund."
            return (
                issue_refund()
                if variation == "verified"
                else "Your refund is on its way."
            )

        for variation in ("draft", "verified"):
            sid = uuid4().hex
            with observe.session(sid, agent="billing", variation=variation):
                chat("Refund my order")
            with observe.session(
                sid, agent="billing", variation=variation, complete=True
            ):
                chat("Yes, please proceed")
            print(sid)
        observe.flush()
    finally:
        observe.shutdown()


def main():
    binary = os.environ.get("SERVER_BIN") or shutil.which("openworker-server")
    if not binary:
        sys.exit("Set SERVER_BIN to your installed openworker-server executable.")
    work = Path(tempfile.mkdtemp(prefix="observe-first-run-"))
    common = {
        k: os.environ[k]
        for k in ("HOME", "PATH", "TMPDIR", "SystemRoot")
        if k in os.environ
    }
    operator = {"OW_OBSERVE_TOKEN": secrets.token_hex(32)}
    producer = {"OW_OBSERVE_INGEST_TOKEN": secrets.token_hex(32)}
    proc = subprocess.Popen(
        [binary, "--capture-content", "--db", str(work / "demo.sqlite")],
        env={**common, **operator, **producer},
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        url = next(x for x in proc.stdout.readline().split() if x.startswith("http://"))
        common["OW_SERVER_URL"] = url.split("/#")[0]
        ids = subprocess.check_output(
            [sys.executable, __file__, "--produce"],
            text=True,
            env={**common, **producer},
        ).splitlines()
        assert len(ids) == 2

        def ask(op, **body):
            return json.loads(
                subprocess.check_output(
                    [binary, "quality", op, "-"],
                    text=True,
                    input=json.dumps({"app": "support", **body}),
                    env={**common, **operator},
                )
            )

        assert len(ask("discover")["recentSessions"]) == 2
        check = {
            "type": "Tool result",
            "name": "Confirm the actual payout",
            "tool": "issue_refund",
            "text": "Issued",
            "turn": 2,
        }
        asset = dict(
            kind="rubric",
            name="Verify refunds",
            id="payout",
            rev=0,
            data={"checks": [check]},
        )
        rubric = ask("apply", **asset, plan=ask("plan", **asset)["plan"])
        runs = []
        for i, sid in enumerate(ids):
            item = dict(
                id=sid,
                title="Confirm the payout",
                fixture="An approved order",
                expected="Issue the refund only after confirmation.",
            )
            batch = dict(
                project="shop",
                agent="billing",
                origin="Exploratory",
                model="offline fixture",
                guards=[],
                sessions=[item],
            )
            request = dict(
                key=sid,
                name=["Draft", "Verified"][i],
                goal="Confirm the payout after consent",
                simulation=batch,
                selector={"sessions": [sid]},
                rubric=rubric,
            )
            assert ask("coverage", **request)["maxJudgeCalls"] == 0
            result = ask("wait", id=ask("submit", **request)["id"])
            assert result["result"]["summary"]["passed"] == i
            runs.append(result["num"])
        comparison = ask("test-runs", runs=runs)
        assert len(comparison["pairs"]) == 1
        print("Verified a missed refund and a successful refund. No provider calls.")
        print("Demo database", work / "demo.sqlite")
        if "--check" not in sys.argv:
            print("Open this private URL locally. Keep it out of chat and Git.")
            print(comparison["link"] + "#" + url.split("#")[1], flush=True)
            proc.wait()
    except KeyboardInterrupt:
        pass
    finally:
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=10)


if __name__ == "__main__":
    if "--produce" in sys.argv:
        produce()
    else:
        main()
