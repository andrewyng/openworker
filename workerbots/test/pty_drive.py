#!/usr/bin/env python3
"""Run a command in a pseudo-terminal and play a script of (wait-for, send) steps."""
import json, os, pty, re, select, sys, time

ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")

def visible(raw):
    text = raw.decode("utf8", "replace")
    # Absolute writes to column one start another visual row in the dock.
    text = re.sub(r"\x1b\[\d+;1H", "\n", text)
    return ANSI.sub("", text.replace("\x1b7","").replace("\x1b8",""))

def main():
    steps = json.loads(sys.argv[1])          # [{"expect": regex, "send": text, "timeout": s}]
    argv = sys.argv[2:]
    pid, fd = pty.fork()
    if pid == 0:
        os.environ["TERM"] = "xterm-256color"
        os.execvp(argv[0], argv)
    import fcntl, struct, termios
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 110, 0, 0))
    seen = b""
    mark = 0
    def pump(timeout):
        nonlocal seen
        r, _, _ = select.select([fd], [], [], timeout)
        if fd in r:
            try:
                data = os.read(fd, 65536)
            except OSError:
                return False
            if not data:
                return False
            seen += data
        return True
    status = "ok"
    for step in steps:
        deadline = time.time() + step.get("timeout", 60)
        pattern = re.compile(step["expect"], re.S) if step.get("expect") else None
        alive = True
        while pattern and alive:
            # Match on what a person would see: no colour codes or cursor moves.
            m = pattern.search(visible(seen), mark)
            if m:
                mark = m.end()
                break
            if time.time() > deadline:
                status = "TIMEOUT waiting for " + step["expect"]
                break
            alive = pump(0.2)
        if status != "ok" or not alive:
            if not alive and status == "ok":
                status = "EXITED before " + str(step.get("expect"))
            break
        time.sleep(step.get("pause", 0.3))
        if "send" in step:
            os.write(fd, step["send"].encode())
    end = time.time() + 15
    while time.time() < end and pump(0.2):
        pass
    try:
        until_exit = time.monotonic() + 1
        while True:
            exited, code = os.waitpid(pid, os.WNOHANG)
            if exited or time.monotonic() >= until_exit:
                break
            time.sleep(0.01)
    except ChildProcessError:
        code = 0
    text = seen.decode("utf8", "replace")
    if os.environ.get("KEEP_ANSI") != "1":
        text = visible(seen)
        # Collapse spinner redraws: keep only the last write of each carriage-return line.
        text = "\n".join(line.rstrip("\r").split("\r")[-1] for line in text.split("\n"))
    sys.stdout.write(text)
    sys.stdout.write("\n[pty] %s, exit status %s\n" % (status, os.waitstatus_to_exitcode(code) if code else 0))

main()
