# Polaris Cam motion-take analysis: atomic file writes and JSON helpers.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import json
import os
import random
import time
import uuid
from datetime import datetime
from pathlib import Path

REPLACE_RETRIES = 8
REPLACE_WAIT_SECONDS = 0.07


def now_iso() -> str:
    """Local time as ISO-8601 with offset, seconds precision."""
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _tmp_path(path: Path) -> Path:
    token = uuid.uuid4().hex[:10]
    return path.with_name("%s.%d.%s.tmp" % (path.name, os.getpid(), token))


def _cleanup(path: Path) -> None:
    try:
        if path.exists():
            path.unlink()
    except OSError:
        pass


def atomic_write_bytes(path: Path, data: bytes) -> None:
    """Write bytes to path via a unique sibling tmp file, then replace."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = _tmp_path(path)
    try:
        with tmp.open("wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        last_error = None
        for attempt in range(REPLACE_RETRIES):
            try:
                os.replace(tmp, path)
                return
            except PermissionError as exc:
                last_error = exc
                time.sleep(REPLACE_WAIT_SECONDS + random.random() * 0.03)
        if last_error is not None:
            raise last_error
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            _cleanup(tmp)


def atomic_write_text(path: Path, text: str, *, encoding: str = "utf-8") -> None:
    atomic_write_bytes(path, text.encode(encoding))


def atomic_write_json(path: Path, payload: dict) -> None:
    text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    atomic_write_text(path, text)


def read_json_object(path: Path) -> dict | None:
    """Return a JSON object, or None if missing, truncated, or invalid."""
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError:
        return None
    if not raw.strip():
        return None
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict):
        return None
    return data


def file_stable(path: Path, seconds: float) -> bool:
    """True when path exists, is non-empty, and its size does not change."""
    try:
        before = path.stat().st_size
    except OSError:
        return False
    if before <= 0:
        return False
    if seconds > 0:
        time.sleep(seconds)
    try:
        after = path.stat().st_size
    except OSError:
        return False
    return before == after and after > 0


def configure_utf8_stdio() -> None:
    """Force CLI stdout/stderr to UTF-8 so JSON is stable on cp950 Windows."""
    import sys

    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if not callable(reconfigure):
            continue
        try:
            reconfigure(encoding="utf-8", errors="strict")
        except Exception:
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass
