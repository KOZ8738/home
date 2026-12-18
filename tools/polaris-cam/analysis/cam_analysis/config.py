# Polaris Cam motion-take analysis: threshold file.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import configparser
import os
import re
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
        # A stuck start the CSV readback explains (video.start_occlusion):
        # the readback went at least this part of the commanded path, and the
        # picture did not break out mid-move by this many times its flow per step.
        "readback_path_fraction": 0.5,
        "break_out_gain_ratio": 5.0,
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
    "motion": {
        # The aircraft's own place in the world at the take's start / end
        # against where the marks were taken (marks.start_world_off_m /
        # end_world_off_m). 0 or less turns the check off.
        "world_off_warn_m": 2.0,
        "world_off_fail_m": 20.0,
    },
    "watch": {
        "poll_seconds": 2,
        "stable_seconds": 1.0,
        "once_timeout_seconds": 30,
        # The Python watchdog over batch\running\ (batch.reap_stale_running).
        "running_grace_seconds": 10.0,
        "viewer_stale_seconds": 60.0,
        "running_job_timeout_seconds": 600.0,
        "recording_job_timeout_seconds": 3600.0,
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
    "readback_path_fraction",
    "break_out_gain_ratio",
    "occluded_fail_fraction",
    "stable_seconds",
    "once_timeout_seconds",
    "world_off_warn_m",
    "world_off_fail_m",
    "running_grace_seconds",
    "viewer_stale_seconds",
    "running_job_timeout_seconds",
    "recording_job_timeout_seconds",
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


# --- polaris-cam.ini, read only ------------------------------------------------------
# The window's settings as the Viewer finds them (viewer.cpp ini_path() /
# motion_folder()). Opened for reading only: never written, never created,
# never locked for writing.


def settings_folder_override() -> Path | None:
    """The folder POLARIS_CAM_SETTINGS names (the Viewer keeps its ini there,
    and its takes in <that folder>\\motion), or None."""
    text = os.environ.get("POLARIS_CAM_SETTINGS") or ""
    text = text.rstrip("\\/")
    return Path(text) if text else None


def settings_ini_path() -> Path:
    """polaris-cam.ini where the Viewer reads it: in the POLARIS_CAM_SETTINGS
    folder, else %APPDATA%\\Polaris Cam\\polaris-cam.ini."""
    override = settings_folder_override()
    if override is not None:
        return override / "polaris-cam.ini"
    appdata = os.environ.get("APPDATA")
    base = Path(appdata) if appdata else Path.home() / "AppData" / "Roaming"
    return base / "Polaris Cam" / "polaris-cam.ini"


def decode_ini_bytes(data: bytes) -> tuple[str, str]:
    """The text of an ini as Windows' profile functions may have written it, and
    the encoding: UTF-16 with a BOM (WritePrivateProfileStringW keeps a file that
    has one in UTF-16), UTF-8 (with or without a BOM), or the ANSI code page,
    cp950 on a Traditional Chinese Windows."""
    if data.startswith(b"\xff\xfe"):
        return data[2:].decode("utf-16-le", errors="replace"), "utf-16-le"
    if data.startswith(b"\xfe\xff"):
        return data[2:].decode("utf-16-be", errors="replace"), "utf-16-be"
    if data.startswith(b"\xef\xbb\xbf"):
        return data[3:].decode("utf-8", errors="replace"), "utf-8-sig"
    # UTF-16 without a BOM: every other byte of ASCII text is zero.
    if len(data) >= 4 and data[1:2] == b"\x00" and data[3:4] == b"\x00" and data[0:1] != b"\x00":
        try:
            return data.decode("utf-16-le"), "utf-16-le"
        except UnicodeDecodeError:
            pass
    try:
        return data.decode("utf-8"), "utf-8"
    except UnicodeDecodeError:
        pass
    try:
        return data.decode("cp950"), "cp950"
    except UnicodeDecodeError:
        return data.decode("cp950", errors="replace"), "cp950"


def parse_profile_text(text: str) -> dict[str, dict[str, str]]:
    """[section] key=value as GetPrivateProfileString reads them: names without
    case, the first of a repeated key, values trimmed, ; comments."""
    sections: dict[str, dict[str, str]] = {}
    current: dict[str, str] | None = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith(";"):
            continue
        if line.startswith("[") and "]" in line:
            name = line[1 : line.index("]")].strip().lower()
            current = sections.setdefault(name, {})
            continue
        if current is None or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip().lower()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        if key and key not in current:
            current[key] = value
    return sections


def read_profile_readonly(path: str | Path) -> dict[str, dict[str, str]] | None:
    """Every section of an ini, read only; None when it is missing or unreadable."""
    try:
        with open(Path(path), "rb") as handle:
            data = handle.read()
    except OSError:
        return None
    text, _encoding = decode_ini_bytes(data)
    return parse_profile_text(text)


OUTPUT_DIR_MAX = 180
_DRIVE_PATH = re.compile(r"^[A-Za-z]:\\")


def output_dir_folder(text: str | None) -> tuple[Path | None, str]:
    """[motion] output_dir as the Viewer takes it (motion_settings.hpp
    output_dir_folder): a local absolute path with a drive letter and at least
    one folder; no UNC, no "..", none of < > " | ? * or a control character, at
    most 180 characters. (folder, "") when it is usable; (None, why) when it is
    not; (None, "") when it is empty (the default folder)."""
    path = str(text or "").strip(" \t")
    if not path:
        return None, ""
    path = path.replace("/", "\\")
    if path.startswith("\\\\"):
        return None, "output_dir 不能是網路路徑（\\\\ 開頭）。"
    if not _DRIVE_PATH.match(path):
        return None, "output_dir 要是完整的本機路徑，例如 E:\\PolarisCamMotion。"
    if ".." in path:
        return None, "output_dir 不能有 ..。"
    for index, ch in enumerate(path):
        if ord(ch) < 0x20 or ch in '<>"|?*' or (ch == ":" and index != 1):
            return None, "output_dir 裡有路徑不能用的字。"
    while len(path) > 3 and path.endswith("\\"):
        path = path[:-1]
    if len(path) <= 3:
        return None, "output_dir 不能是磁碟根目錄，請指定一個資料夾。"
    if "\\\\" in path:
        return None, "output_dir 裡有空的資料夾名稱（\\\\）。"
    if len(path) > OUTPUT_DIR_MAX:
        return None, "output_dir 太長。"
    return Path(path), ""


_DRIVE_REMOVABLE = 2
_DRIVE_FIXED = 3


def _local_drive(folder: Path) -> bool:
    """A fixed or removable disk that is there (GetDriveTypeW), as the Viewer
    asks; off Windows (tests), any drive."""
    if os.name != "nt":
        return True
    try:
        import ctypes

        kind = ctypes.windll.kernel32.GetDriveTypeW(str(folder)[:3])
    except Exception:  # noqa: BLE001 — cannot ask: take the folder as the Viewer would not refuse it
        return True
    return kind in (_DRIVE_FIXED, _DRIVE_REMOVABLE)


def configured_output_dir(ini_path: str | Path | None = None) -> Path | None:
    """polaris-cam.ini's [motion] output_dir when the Viewer would use it, else None."""
    sections = read_profile_readonly(ini_path if ini_path else settings_ini_path())
    if not sections:
        return None
    folder, _why = output_dir_folder((sections.get("motion") or {}).get("output_dir"))
    if folder is None or not _local_drive(folder):
        return None
    return folder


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
