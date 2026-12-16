# Polaris Cam batch state lock: exclusive create with retry and stale cleanup.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import os
import time
from pathlib import Path

DEFAULT_TIMEOUT = 30.0
DEFAULT_STALE = 90.0
RETRY_SECONDS = 0.05


class LockError(Exception):
    """Could not acquire the batch lock in time."""


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        try:
            import ctypes

            kernel32 = ctypes.windll.kernel32
            handle = kernel32.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
            if handle:
                kernel32.CloseHandle(handle)
                return True
            return False
        except Exception:
            return True
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def _lock_stale(path: Path, stale_seconds: float) -> bool:
    try:
        age = time.time() - path.stat().st_mtime
        raw = path.read_text(encoding="utf-8").strip().split()
    except OSError:
        return False
    pid = 0
    if raw:
        try:
            pid = int(raw[0])
        except ValueError:
            pid = 0
    if pid and not _pid_alive(pid) and age >= 1.0:
        return True
    return age >= stale_seconds


class ExclusiveLock:
    """Cross-process lock using O_CREAT|O_EXCL, with retry and stale-lock removal."""

    def __init__(
        self,
        path: str | Path,
        *,
        timeout: float = DEFAULT_TIMEOUT,
        stale_seconds: float = DEFAULT_STALE,
    ):
        self.path = Path(path)
        self.timeout = float(timeout)
        self.stale_seconds = float(stale_seconds)
        self._fd = None

    def acquire(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        deadline = time.time() + self.timeout
        payload = ("%d %s\n" % (os.getpid(), time.time())).encode("utf-8")
        while True:
            try:
                fd = os.open(str(self.path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                try:
                    os.write(fd, payload)
                except OSError:
                    os.close(fd)
                    try:
                        self.path.unlink()
                    except OSError:
                        pass
                    raise
                self._fd = fd
                return
            except FileExistsError:
                if _lock_stale(self.path, self.stale_seconds):
                    try:
                        self.path.unlink()
                    except OSError:
                        pass
                    continue
                if time.time() >= deadline:
                    raise LockError("無法取得鎖：%s" % self.path)
                time.sleep(RETRY_SECONDS)
            except PermissionError:
                if time.time() >= deadline:
                    raise LockError("無法取得鎖：%s" % self.path)
                time.sleep(RETRY_SECONDS)

    def release(self) -> None:
        fd = self._fd
        self._fd = None
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            if self.path.exists():
                self.path.unlink()
        except OSError:
            pass

    def __enter__(self) -> "ExclusiveLock":
        self.acquire()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.release()
