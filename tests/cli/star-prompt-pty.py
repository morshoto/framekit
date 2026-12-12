"""Run a test workflow with independently redirectable terminal streams."""
import errno
import os
import pty
import select
import subprocess
import sys
import time

mode, reply, *command = sys.argv[1:]
master, slave = pty.openpty()
child = subprocess.Popen(
    command,
    stdin=subprocess.DEVNULL if mode == "redirect-input" else slave,
    stdout=subprocess.PIPE if mode == "redirect-output" else slave,
)
os.close(slave)
reader = child.stdout.fileno() if child.stdout else master
deadline = time.monotonic() + 12
output = bytearray()
answered = False
try:
    while time.monotonic() < deadline:
        ready, _, _ = select.select([reader], [], [], 0.1)
        if not ready:
            continue
        try:
            chunk = os.read(reader, 4096)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        if not chunk:
            break
        output.extend(chunk)
        if b"Choice: " in output and not answered and reply:
            os.write(master, b"\x1b" if reply == "escape" else (reply + "\r").encode())
            answered = True
            if reply == "escape":
                deadline = time.monotonic() + 3
    sys.stdout.buffer.write(output)
    sys.exit(child.wait(timeout=2))
finally:
    if child.poll() is None:
        child.kill()
        child.wait()
    os.close(master)
