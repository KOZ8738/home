# Polaris Cam motion-take analysis: pose, correlation, verdict helpers.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import math
from typing import Iterable, Sequence

GIVEN_KEYS = ("x_m", "y_m", "z_m", "heading_deg", "pitch_deg", "bank_deg")
READBACK_KEYS = ("rb_x_m", "rb_y_m", "rb_z_m", "rb_heading_deg", "rb_pitch_deg", "rb_bank_deg")


def as_float(row: dict, key: str):
    value = row.get(key, "")
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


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


def row_has_numbers(row: dict, keys: Sequence[str]) -> bool:
    return all(as_float(row, key) is not None for key in keys)


def require_given_pose(rows: Sequence[dict]) -> None:
    from .take_io import TakeError

    for i, row in enumerate(rows):
        if not row_has_numbers(row, GIVEN_KEYS):
            raise TakeError("CSV 第 %d 列座標或角度欄是空的，take 可能還在寫" % (i + 1))


def command_steps(rows: Sequence[dict], angle_metres_per_deg: float = 0.05) -> list[float]:
    """Per-picture camera command magnitude, picture i vs i-1. Length len(rows)-1."""
    require_given_pose(rows)
    return [_pose_step(rows[i - 1], rows[i], GIVEN_KEYS, angle_metres_per_deg) for i in range(1, len(rows))]


def pose_errors(rows: Sequence[dict]) -> dict:
    require_given_pose(rows)
    pos, heading, pitch, bank = [], [], [], []
    missing = 0
    for row in rows:
        if not row_has_numbers(row, READBACK_KEYS):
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

    total = len(rows)
    return {
        "position_m": stats(pos),
        "heading_deg": stats(heading),
        "pitch_deg": stats(pitch),
        "bank_deg": stats(bank),
        "missing_readback": missing,
        "missing_readback_fraction": (missing / total) if total else 1.0,
        "rows": total,
    }


def _pose_step(prev: dict, cur: dict, keys: Sequence[str], angle_metres_per_deg: float) -> float:
    """How far one pose is from the other, as command_steps measures it:
    metres, with the angle changes folded in at angle_metres_per_deg."""
    x, y, z, heading, pitch, bank = keys
    dx = as_float(cur, x) - as_float(prev, x)
    dy = as_float(cur, y) - as_float(prev, y)
    dz = as_float(cur, z) - as_float(prev, z)
    dang = (
        angle_diff_deg(as_float(cur, heading), as_float(prev, heading))
        + abs(as_float(cur, pitch) - as_float(prev, pitch))
        + angle_diff_deg(as_float(cur, bank), as_float(prev, bank))
    )
    return math.sqrt(dx * dx + dy * dy + dz * dz) + angle_metres_per_deg * dang


def readback_follows(
    rows: Sequence[dict],
    start: int,
    end: int,
    *,
    position_m: float,
    angle_deg: float,
    angle_metres_per_deg: float = 0.05,
    path_fraction: float = 0.5,
) -> dict:
    """Whether the CSV proves the camera went where it was told over rows
    [start, end): every one of them (and the row before the first) has its
    readback, each readback is within position_m / angle_deg of its given
    pose, and the readback moved at least path_fraction of the commanded path
    (a readback stuck at the start, within tolerance of a slow command, does
    not pass). The picture is not looked at: this is the camera's own word."""
    first = max(int(start), 1)
    last = int(end)
    out = {
        "follows": False,
        "rows": max(last - first, 0),
        "commanded_m": None,
        "readback_m": None,
        "max_position_m": None,
        "max_angle_deg": None,
    }
    if last <= first or last > len(rows):
        return out
    for i in range(first - 1, last):
        if not row_has_numbers(rows[i], GIVEN_KEYS) or not row_has_numbers(rows[i], READBACK_KEYS):
            return out
    worst_pos = worst_ang = 0.0
    commanded = travelled = 0.0
    for i in range(first, last):
        row = rows[i]
        dx = as_float(row, "x_m") - as_float(row, "rb_x_m")
        dy = as_float(row, "y_m") - as_float(row, "rb_y_m")
        dz = as_float(row, "z_m") - as_float(row, "rb_z_m")
        worst_pos = max(worst_pos, math.sqrt(dx * dx + dy * dy + dz * dz))
        worst_ang = max(
            worst_ang,
            angle_diff_deg(as_float(row, "heading_deg"), as_float(row, "rb_heading_deg")),
            abs(as_float(row, "pitch_deg") - as_float(row, "rb_pitch_deg")),
            angle_diff_deg(as_float(row, "bank_deg"), as_float(row, "rb_bank_deg")),
        )
        commanded += _pose_step(rows[i - 1], row, GIVEN_KEYS, angle_metres_per_deg)
        travelled += _pose_step(rows[i - 1], row, READBACK_KEYS, angle_metres_per_deg)
    out.update(
        commanded_m=commanded,
        readback_m=travelled,
        max_position_m=worst_pos,
        max_angle_deg=worst_ang,
    )
    out["follows"] = bool(
        commanded > 0.0
        and worst_pos <= position_m
        and worst_ang <= angle_deg
        and travelled >= path_fraction * commanded
    )
    return out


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


def path_kind(info: dict) -> str:
    """The take's path as its .json says it (path.kind: line, orbit, curve or,
    from Viewer 0.3.15, fixed); line when it does not say (before 0.3.12)."""
    kind = json_number(info, "path", "kind")
    return kind if isinstance(kind, str) and kind else "line"


def is_fixed(info: dict) -> bool:
    """定點錄影 (path=fixed): the camera held at the marked start the whole
    take. Its pictures do not move by design, so optical flow, duplicate
    pictures and a stuck start say nothing about whether it followed."""
    return path_kind(info) == "fixed"


def _world_off(info: dict, key: str) -> float | None:
    value = json_number(info, "marks", key)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    value = float(value)
    if not math.isfinite(value) or value < 0:
        return None
    return value


def world_offsets(info: dict) -> dict:
    """The take's marks.start_world_off_m / end_world_off_m (metres between
    where the simulator put the camera in the world when the view was marked
    and at the take's first / last picture), and the larger; None when the
    take does not say (no marks, or the Viewer could not tell)."""
    start = _world_off(info, "start_world_off_m")
    end = _world_off(info, "end_world_off_m")
    known = [value for value in (start, end) if value is not None]
    return {
        "start_world_off_m": start,
        "end_world_off_m": end,
        "max_world_off_m": max(known) if known else None,
    }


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


def picture_ref(csv_frame: int) -> dict:
    """CSV frame is 0-based; picture is the 1-based number people count."""
    return {"csv_frame": int(csv_frame), "picture": int(csv_frame) + 1}


def picture_refs(frames: Iterable[int]) -> list[dict]:
    return [picture_ref(i) for i in frames]


def consecutive_runs(flags: Iterable[bool]) -> list[tuple[int, int]]:
    runs = []
    start = None
    last = -1
    for i, flag in enumerate(flags):
        last = i
        if flag and start is None:
            start = i
        elif not flag and start is not None:
            runs.append((start, i - 1))
            start = None
    if start is not None:
        runs.append((start, last))
    return runs
