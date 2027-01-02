#!/usr/bin/env python3
"""A terminal nobody sees, showing a background Claude Code session (docs/ARCHITECTURE.md §9.14).

    bg_view.py --pid <the session's pid> -- <claude> attach <id>

A session started with `claude --bg` has no terminal of ours, so text could only reach it through the inbox (with the
English frame). This opens a pty, runs `relay.py … -- claude attach <id>` in it and throws the screen away: the relay
then takes keystrokes for that session exactly as it does for one opened on the PC.

⚠️ It ends when stdin closes (the agent holds the other end: closed after a while without use, or when the agent goes
   away). Only `claude attach` ends with it: the background session goes on (measured 2026-12-28).
⚠️ Nothing of the screen is kept or logged.

    bg_view.py --start <id> -- <agy> …

An agy started from the phone (docs/AGY.md §22): agy has no background mode, so this terminal **is** where it runs. It
does not watch stdin and goes on when the agent stops; it ends when agy does, and agy ends with it.
"""

from __future__ import annotations

import argparse
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

# The size `claude --bg` gives its own terminal (measured on 2.1.358): the same, so attaching does not redraw it
ROWS, COLS = 50, 200


def main() -> int:
    ap = argparse.ArgumentParser()
    who = ap.add_mutually_exclusive_group(required=True)
    who.add_argument("--pid", type=int)
    who.add_argument("--start")
    ap.add_argument("cmd", nargs=argparse.REMAINDER)
    args = ap.parse_args()
    cmd = args.cmd[1:] if args.cmd and args.cmd[0] == "--" else args.cmd
    if not cmd:
        return 2
    relay = os.path.join(os.path.dirname(os.path.abspath(__file__)), "relay.py")
    pid, fd = pty.fork()
    if pid == 0:
        try:
            fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
            os.environ["TERM"] = "xterm-256color"
            # ⚠️ Set by someone, it would make the relay step aside (no keystrokes): this terminal exists only for it
            os.environ.pop("NYAN_REMOTE_NO_RELAY", None)
            os.execv(sys.executable, [sys.executable, relay, *(["--start", args.start] if args.start else ["--pane-pid", str(args.pid)]), "--", *cmd])
        except OSError:
            pass
        os._exit(127)
    watched = [fd] if args.start else [fd, 0]
    try:
        while True:
            r, _, _ = select.select(watched, [], [])
            if fd in r:
                try:
                    if not os.read(fd, 65536):
                        break
                except OSError:
                    break
            if 0 in r and not os.read(0, 4096):
                break
    except KeyboardInterrupt:
        pass
    # Closing the terminal ends the relay (SIGHUP: it takes back its announcement) and `claude attach`
    try:
        os.close(fd)
    except OSError:
        pass
    end = time.monotonic() + 3.0
    while time.monotonic() < end:
        if os.waitpid(pid, os.WNOHANG)[0]:
            return 0
        time.sleep(0.05)
    try:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
    except OSError:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
