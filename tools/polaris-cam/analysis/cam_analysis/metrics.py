# Polaris Cam motion-take analysis: pose, correlation, verdict helpers.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import math
from typing import Iterable, Sequence


def as_float(row: dict, key: str):
    value = row.get(key, "")
    if value is None or value == "":
        return None
    return float(value)


def wrap_deg(delta: float) -> float:
    return (delta + 180.0) % 360.0 - 180.0


def angle_diff_deg(a: float, b: float) -> float:
    return abs(wrap_deg(a - b))


def pearson(xs: Sequence[float], ys: Sequence[float]) -> float | None:
    n = min(len(xs), len(ys))
    if n < 3:
        return None
    mx = sum(xs[:n]) / n
    my = sum(ys[:n]) / n
    num = dx = dy = 0.0
    for i in range(n):
        vx = xs[i] - mx
        vy = ys[i] - my
        num += vx * vy
        dx += vx * vx
        dy += vy * vy
    if dx <= 1e-18 or dy <= 1e-18:
        return None
    return num / math.sqrt(dx * dy)


def command_steps(rows: Sequence[dict], angle_metres_per_deg: float = 0.05) -> list[float]:
    """Per-picture camera command magnitude, picture i vs i-1. Length len(rows)-1."""
    steps = []
    for i in range(1, len(rows)):
        prev, cur = rows[i - 1], rows[i]
        dx = as_float(cur, "x_m") - as_float(prev, "x_m")
        dy = as_float(cur, "y_m") - as_float(prev, "y_m")
        dz = as_float(cur, "z_m") - as_float(prev, "z_m")
        dist = math.sqrt(dx * dx + dy * dy + dz * dz)
        dang = (
            angle_diff_deg(as_float(cur, "heading_deg"), as_float(prev, "heading_deg"))
            + abs(as_float(cur, "pitch_deg") - as_float(prev, "pitch_deg"))
            + angle_diff_deg(as_float(cur, "bank_deg"), as_float(prev, "bank_deg"))
        )
        steps.append(dist + angle_metres_per_deg * dang)
    return steps


def pose_errors(rows: Sequence[dict]) -> dict:
    pos, heading, pitch, bank = [], [], [], []
    missing = 0
    for row in rows:
        if as_float(row, "rb_x_m") is None:
            missing += 1
            continue
        dx = as_float(row, "x_m") - as_float(row, "rb_x_m")
        dy = as_float(row, "y_m") - as_float(row, "rb_y_m")
        dz = as_float(row, "z_m") - as_float(row, "rb_z_m")
        pos.append(math.sqrt(dx * dx + dy * dy + dz * dz))
        heading.append(angle_diff_deg(as_float(row, "heading_deg"), as_float(row, "rb_heading_deg")))
        pitch.append(abs(as_float(row, "pitch_deg") - as_float(row, "rb_pitch_deg")))
        bank.append(angle_diff_deg(as_float(row, "bank_deg"), as_float(row, "rb_bank_deg")))

    def stats(values: list[float]) -> dict:
        if not values:
            return {"max": None, "mean": None, "count": 0}
        return {
            "max": max(values),
            "mean": sum(values) / len(values),
            "count": len(values),
        }

    return {
        "position_m": stats(pos),
        "heading_deg": stats(heading),
        "pitch_deg": stats(pitch),
        "bank_deg": stats(bank),
        "missing_readback": missing,
    }


def first_move_frame(rows: Sequence[dict]) -> int:
    for i, row in enumerate(rows):
        if (row.get("phase") or "").strip() == "move":
            return i
    return 0


def latency_pictures(info: dict) -> int:
    response = info.get("response") or {}
    pair = response.get("latency_pictures") or [0, 0]
    try:
        return int(max(pair))
    except (TypeError, ValueError):
        return 0


def json_number(info: dict, *keys, default=None):
    cur = info
    for key in keys:
        if not isinstance(cur, dict) or key not in cur:
            return default
        cur = cur[key]
    return cur


def raise_level(current: str, new: str) -> str:
    order = {"PASS": 0, "WARN": 1, "FAIL": 2}
    return new if order[new] > order[current] else current


def grade_high(value, warn, fail) -> str | None:
    if value is None:
        return None
    if value >= fail:
        return "FAIL"
    if value >= warn:
        return "WARN"
    return None


def grade_low(value, warn, fail) -> str | None:
    if value is None:
        return None
    if value <= fail:
        return "FAIL"
    if value <= warn:
        return "WARN"
    return None


def even_indices(frame_count: int, count: int) -> list[int]:
    if frame_count <= 0:
        return []
    count = min(max(count, 1), frame_count)
    if count == 1:
        return [0]
    return [round(i * (frame_count - 1) / (count - 1)) for i in range(count)]


def consecutive_runs(flags: Iterable[bool]) -> list[tuple[int, int]]:
    runs = []
    start = None
    for i, flag in enumerate(flags):
        if flag and start is None:
            start = i
        elif not flag and start is not None:
            runs.append((start, i - 1))
            start = None
    if start is not None:
        runs.append((start, i))
    return runs
