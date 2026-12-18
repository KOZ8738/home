# Shared fixtures for batch / MIRAI tests.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import json
import unittest
from pathlib import Path

import cv2
import numpy as np

FAST_INI = """
[watch]
poll_seconds = 1
stable_seconds = 0.05
once_timeout_seconds = 2
"""


def write_fast_config(folder: Path) -> Path:
    path = folder / "fast.ini"
    path.write_text(FAST_INI, encoding="utf-8")
    return path


def _cabin(shift: int, size=(160, 90)):
    frame = np.zeros((size[1], size[0], 3), dtype=np.uint8)
    frame[:] = (40, 40, 40)
    cv2.rectangle(frame, (10 + shift, 10), (50 + shift, 70), (200, 180, 40), -1)
    return frame


def write_take(folder: Path, stem: str, frames: int = 12) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    base = folder / stem
    writer = cv2.VideoWriter(str(base.with_suffix(".mp4")), cv2.VideoWriter_fourcc(*"mp4v"), 10, (160, 90))
    if not writer.isOpened():
        raise unittest.SkipTest("此環境寫不出測試用 MP4")
    for i in range(frames):
        writer.write(_cabin(i * 2))
    writer.release()
    header = (
        "frame,phase,x_m,y_m,z_m,heading_deg,pitch_deg,bank_deg,"
        "rb_x_m,rb_y_m,rb_z_m,rb_heading_deg,rb_pitch_deg,rb_bank_deg\n"
    )
    lines = [header]
    for i in range(frames):
        y = 0.0 if i < 3 else 0.1 * (i - 2)
        lines.append("%d,move,0,%.4f,0,1,-8,0,0,%.4f,0,1,-8,0\n" % (i, y, y))
    base.with_suffix(".csv").write_text("".join(lines), encoding="utf-8")
    info = {
        "format": "polaris-cam-motion",
        "frames": frames,
        "fps": 10,
        "mp4": base.with_suffix(".mp4").name,
        "csv": base.with_suffix(".csv").name,
        "response": {"latency_pictures": [1, 1], "latency_ms": 30},
        "recorded": {"encoder_failures": 0},
        "frame_generation": {"on": False, "setting": "NONE"},
    }
    base.with_suffix(".json").write_text(json.dumps(info), encoding="utf-8")
    return base


def write_batch_list(path: Path, shots: list[dict], batch_id: str | None = None) -> Path:
    payload = {"shots": shots}
    if batch_id:
        payload["batch_id"] = batch_id
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def simulate_viewer_success(motion: Path, job_id: str, take_json: Path, batch_id: str, label: str, attempt: int = 1) -> Path:
    batch = motion / "batch"
    queue_ini = batch / "queue" / ("%s.ini" % job_id)
    done = batch / "done"
    done.mkdir(parents=True, exist_ok=True)
    if queue_ini.is_file():
        queue_ini.replace(done / queue_ini.name)
    result = {
        "schema": 1,
        "job_id": job_id,
        "batch_id": batch_id,
        "label": label,
        "attempt": attempt,
        "ok": True,
        "cancelled": False,
        "started_at": "2026-12-17T07:20:01+08:00",
        "finished_at": "2026-12-17T07:20:45+08:00",
        "take_stem": take_json.stem,
        "take_json": str(take_json.resolve()),
        "failed_json": None,
        "summary": "ok",
    }
    path = done / ("%s.result.json" % job_id)
    path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def simulate_viewer_failure(
    motion: Path,
    job_id: str,
    batch_id: str,
    label: str,
    *,
    attempt: int = 1,
    summary: str = "偵測到 ChasePlane",
    failed: dict | None = None,
    failure_kind: str | None = None,
    cancelled: bool = False,
) -> Path:
    batch = motion / "batch"
    queue_ini = batch / "queue" / ("%s.ini" % job_id)
    done = batch / "done"
    done.mkdir(parents=True, exist_ok=True)
    if queue_ini.is_file():
        queue_ini.replace(done / queue_ini.name)
    failed_path = None
    if failed is not None:
        failed_path = motion / ("failed-%s.json" % job_id)
        failed_path.write_text(json.dumps(failed, ensure_ascii=False, indent=2), encoding="utf-8")
    result = {
        "schema": 1,
        "job_id": job_id,
        "batch_id": batch_id,
        "label": label,
        "attempt": attempt,
        "ok": False,
        "cancelled": bool(cancelled),
        "started_at": "2026-12-17T07:20:01+08:00",
        "finished_at": "2026-12-17T07:20:05+08:00",
        "take_stem": None,
        "take_json": None,
        "failed_json": str(failed_path.resolve()) if failed_path else None,
        "summary": summary,
    }
    if failure_kind is not None:
        # Level 2 Viewers say what kind of failure it was; older ones do not.
        result["failure_kind"] = failure_kind
    path = done / ("%s.result.json" % job_id)
    path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    return path
