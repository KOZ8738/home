# Polaris Cam motion-take analysis: threshold file.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import configparser
from pathlib import Path

DEFAULTS = {
    "pose": {
        "position_warn_m": 0.02,
        "position_fail_m": 0.10,
        "angle_warn_deg": 0.25,
        "angle_fail_deg": 1.0,
        "missing_readback_warn": 0.10,
        "missing_readback_fail": 0.50,
    },
    "timing": {
        "latency_warn_pictures": 6,
        "latency_fail_pictures": 12,
    },
    "frames": {
        "encoder_fail_count": 1,
        "duplicate_mean_abs": 0.005,
        "duplicate_warn": 1,
        "duplicate_fail": 5,
        "black_mean": 8,
        "white_mean": 247,
        "black_white_fraction": 0.98,
        "black_white_fail": 1,
        "require_matching_frame_counts": 1,
    },
    "flow": {
        "corr_warn": 0.75,
        "corr_fail": 0.50,
        "flow_width": 320,
        "angle_metres_per_deg": 0.05,
    },
    "start": {
        "window_frames": 24,
        "mono_fraction": 0.42,
        "luma_std_max": 28,
        "mono_color_distance": 22,
        "stuck_flow": 0.08,
        "moving_step_m": 0.002,
        "stuck_frames": 8,
        "start_stuck_grace_frames": 6,
        "occluded_fail_fraction": 0.50,
        "start_occluded_level": "warn",
    },
    "generation": {
        "frame_generation_on": "fail",
    },
    "contact": {
        "count": 16,
        "max_bytes": 2000000,
        "tile_width": 320,
        "tile_height": 180,
    },
    "watch": {
        "poll_seconds": 2,
        "stable_seconds": 1.0,
        "once_timeout_seconds": 30,
    },
}

_FLOAT_KEYS = {
    "position_warn_m",
    "position_fail_m",
    "angle_warn_deg",
    "angle_fail_deg",
    "missing_readback_warn",
    "missing_readback_fail",
    "duplicate_mean_abs",
    "black_mean",
    "white_mean",
    "black_white_fraction",
    "corr_warn",
    "corr_fail",
    "angle_metres_per_deg",
    "mono_fraction",
    "luma_std_max",
    "mono_color_distance",
    "stuck_flow",
    "moving_step_m",
    "occluded_fail_fraction",
    "stable_seconds",
    "once_timeout_seconds",
}
_INT_KEYS = {
    "latency_warn_pictures",
    "latency_fail_pictures",
    "encoder_fail_count",
    "duplicate_warn",
    "duplicate_fail",
    "black_white_fail",
    "require_matching_frame_counts",
    "flow_width",
    "window_frames",
    "stuck_frames",
    "start_stuck_grace_frames",
    "count",
    "max_bytes",
    "tile_width",
    "tile_height",
    "poll_seconds",
}
_STR_KEYS = {"start_occluded_level", "frame_generation_on"}


def default_config_path() -> Path:
    return Path(__file__).resolve().parent.parent / "thresholds.ini"


def _coerce(key: str, raw: str):
    text = raw.strip()
    if key in _STR_KEYS:
        return text.lower()
    if key in _INT_KEYS:
        return int(float(text))
    if key in _FLOAT_KEYS:
        return float(text)
    try:
        if "." in text:
            return float(text)
        return int(text)
    except ValueError:
        return text


def load_thresholds(path: str | Path | None = None) -> dict:
    """Return nested thresholds, defaults filled in, file values overriding."""
    merged = {section: dict(values) for section, values in DEFAULTS.items()}
    config_path = Path(path) if path else default_config_path()
    if config_path.is_file():
        parser = configparser.ConfigParser(inline_comment_prefixes=("#", ";"))
        parser.read(config_path, encoding="utf-8")
        for section in parser.sections():
            bucket = merged.setdefault(section, {})
            for key, raw in parser.items(section):
                bucket[key] = _coerce(key, raw)
    contact = merged["contact"]
    contact["count"] = min(16, max(12, int(contact["count"])))
    return merged
