# Polaris Cam batch state lock: exclusive create with retry and stale cleanup.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import os
import time
import uuid
from pathlib import Path

DEFAULT_TIMEOUT = 30.0
DEFAULT_STALE = 90.0
RETRY_SECONDS = 0.05
DEAD_PID_GRACE = 1.0

_ERROR_INVALID_PARAMETER = 87  # OpenProcess: no such process
_STILL_ACTIVE = 259


class LockError(Exception):
    """Could not acquire the batch lock in time."""


def _pid_alive(pid: int) -> bool:
    """True unless the process is known to be gone.

    Anything we cannot decide (access denied, API failure) counts as alive, so a
    lock held by a live process is never taken over just because we could not
    look at it.
    """
    if pid <= 0:
        return False
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
            kernel32.GetExitCodeProcess.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
            kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
            handle = kernel32.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
            if not handle:
                return ctypes.get_last_error() != _ERROR_INVALID_PARAMETER
            try:
                code = wintypes.DWORD()
                if kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                    return code.value == _STILL_ACTIVE
                return True
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return True
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        # EPERM and friends: the process exists but belongs to someone else.
        return True
    return True


def _read_owner(path: Path) -> tuple[int, str] | None:
    """(pid, token) from a lock file; pid 0 / token "" when the content is unusable."""
    try:
        raw = path.read_text(encoding="utf-8").strip().split()
    except (OSError, UnicodeDecodeError):
        return None
    pid = 0
    token = ""
    if raw:
        try:
            pid = int(raw[0])
        except ValueError:
            pid = 0
    if len(raw) >= 2:
        token = raw[1]
    return pid, token


def _lock_stale(path: Path, stale_seconds: float) -> bool:
    """A lock is stale only if its owner is certainly dead, or it names no owner at all.

    A live owner keeps the lock however old the file is; the waiter's timeout is
    what bounds the wait.
    """
    try:
        age = time.time() - path.stat().st_mtime
    except OSError:
        return False
    owner = _read_owner(path)
    if owner is None:
        return False
    pid = owner[0]
    if pid > 0:
        return age >= DEAD_PID_GRACE and not _pid_alive(pid)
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
        self._token = ""

    def _timed_out(self, deadline: float) -> None:
        if time.time() >= deadline:
            raise LockError("無法取得鎖：%s" % self.path)

    def acquire(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        deadline = time.time() + self.timeout
        token = uuid.uuid4().hex
        payload = ("%d %s %s\n" % (os.getpid(), token, time.time())).encode("utf-8")
        while True:
            try:
                fd = os.open(str(self.path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            except FileExistsError:
                if _lock_stale(self.path, self.stale_seconds):
                    try:
                        self.path.unlink()
                        continue
                    except FileNotFoundError:
                        continue
                    except OSError:
                        pass  # still open somewhere (WinError 32) or no rights: wait like a live lock
                self._timed_out(deadline)
                time.sleep(RETRY_SECONDS)
                continue
            except PermissionError:
                self._timed_out(deadline)
                time.sleep(RETRY_SECONDS)
                continue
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
            self._token = token
            return

    def release(self) -> None:
        fd = self._fd
        token = self._token
        self._fd = None
        self._token = ""
        if fd is None:
            return
        try:
            os.close(fd)
        except OSError:
            pass
        # Only remove the file if it is still ours; someone may have taken over.
        owner = _read_owner(self.path)
        if owner is None or owner != (os.getpid(), token):
            return
        try:
            self.path.unlink()
        except OSError:
            pass

    def __enter__(self) -> "ExclusiveLock":
        self.acquire()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.release()
