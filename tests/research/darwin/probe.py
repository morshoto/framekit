"""Run with python3 on macOS with Xcode command line tools. Synthetic files only."""

import ctypes
import errno
import os
from pathlib import Path
import select
import subprocess
import tempfile

SOURCE = Path(__file__).resolve().parent


def barrier(child, expected):
    assert select.select([child.stdout], [], [], 15)[0]
    assert child.stdout.readline().strip() == expected


def probe(root):
    for compiler, source, output in [
        ("swiftc", "Coordinate.swift", "coordinate"),
        ("clang", "delegate.c", "delegate"),
    ]:
        subprocess.run(["xcrun", compiler, SOURCE / source, "-o", root / output], check=True)

    for mode, expected in [("noop", None), ("replace", b"A"), ("overwrite", b"B")]:
        payload = root / "input"
        payload.write_bytes(b"A")
        with subprocess.Popen([root / "delegate"], cwd=root, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE) as child:
            child.stdin.write(b"1" if expected else b"0")
            child.stdin.flush()
            barrier(child, b"invalid")
            effect = root / "effect"
            assert not effect.exists()
            if mode == "replace":
                payload.rename(root / "original")
            payload.write_bytes(b"B")
            child.communicate(b"!", timeout=15)
            assert child.returncode == 0
            observed = effect.read_bytes() if effect.exists() else None
            assert observed == expected
            print("after client invalidation", mode, observed)
            if observed is not None:
                effect.unlink()

    parent = root / "approved"
    parent.mkdir(mode=0o700)
    xml = parent / "payload"
    xml.write_bytes(b"approved")
    rename = ctypes.CDLL(None, use_errno=True).renameatx_np
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    with subprocess.Popen([root / "coordinate"], cwd=parent, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE) as child, xml.open("rb") as pinned:
        barrier(child, b"holding")
        fd = os.open(parent, os.O_DIRECTORY | os.O_RDONLY)
        try:
            os.mkdir("staged", dir_fd=fd)
            # Darwin RENAME_EXCL from sys/stdio.h
            assert rename(fd, b"staged", fd, b"target", 4) == 0
            os.mkdir("second", dir_fd=fd)
            assert rename(fd, b"second", fd, b"target", 4) == -1
            assert ctypes.get_errno() == errno.EEXIST
            before = os.stat("target", dir_fd=fd)
            parent.rename(root / "moved")
            parent.mkdir()
            (parent / "target").mkdir()
            xml.write_bytes(b"substitute")
            assert os.path.samestat(before, os.stat("target", dir_fd=fd))
            assert not os.path.samestat(before, (parent / "target").stat())
            assert pinned.read() == b"approved" and xml.read_bytes() == b"substitute"
            print("exclusive rename rejects collision, URL diverges under coordination")
        finally:
            os.close(fd)
            child.communicate(b"release\n", timeout=15)
        assert child.returncode == 0


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    with tempfile.TemporaryDirectory() as directory:
        probe(Path(directory).resolve())
