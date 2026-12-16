# Polaris Cam motion-take analysis: atomic file writes and JSON helpers.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import json
import os
from datetime import datetime
from pathlib import Path


def now_iso() -> str:
    """Local time as ISO-8601 with offset, seconds precision."""
    return datetime.now().astimezone().isoformat(timespec="seconds")


def atomic_write_bytes(path: Path, data: bytes) -> None:
    """Write bytes to path via a sibling .tmp file, then replace."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with tmp.open("wb") as handle:
        handle.write(data)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)


def atomic_write_text(path: Path, text: str) -> None:
    atomic_write_bytes(path, text.encode("utf-8"))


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
    import time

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
