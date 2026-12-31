"""Private per-job storage with advisory locks for crash recovery on Linux."""

import fcntl
import os
import shutil
import tempfile
import time
from pathlib import Path

TTL = int(os.getenv("JOB_TTL_SECONDS", "3600"))


def root():
    path = Path(tempfile.gettempdir()) / f"voiceisolator-{os.getuid()}"
    path.mkdir(mode=0o700, exist_ok=True)
    if (
        path.is_symlink()
        or path.stat().st_uid != os.getuid()
        or path.stat().st_mode & 0o077
    ):
        raise PermissionError("Unsafe temporary directory")
    return path


class Workspace:
    def __init__(self):
        self.temp = tempfile.TemporaryDirectory(dir=root(), prefix="job-")
        self.name = self.temp.name
        self.lock = (Path(self.name) / ".lease").open("xb")
        fcntl.flock(self.lock, fcntl.LOCK_EX)

    def cleanup(self):
        try:
            self.temp.cleanup()
        finally:
            self.lock.close()


def reap():
    removed = 0
    for path in root().glob("job-*"):
        if path.is_symlink():
            continue
        try:
            with (path / ".lease").open("rb") as lease:
                if time.time() - os.fstat(lease.fileno()).st_mtime < TTL:
                    continue
                fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                shutil.rmtree(path)
                removed += 1
        except (BlockingIOError, FileNotFoundError):
            continue
    return removed


if __name__ == "__main__":
    print(f"Removed {reap()} expired, inactive workspaces.")
