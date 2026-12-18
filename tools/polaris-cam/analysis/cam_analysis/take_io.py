# Polaris Cam motion-take analysis: locate and read a take.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import csv
import json
from pathlib import Path


class TakeError(Exception):
    """The take cannot be read."""


class IncompleteTake(TakeError):
    """The three files are not a finished take yet."""


def resolve_take(path: str | Path) -> dict:
    """Accept a .json / .csv / .mp4 / stem and return sibling paths."""
    given = Path(path).expanduser()
    if given.is_dir():
        raise TakeError("請給 take 的 .json（或同名的 .csv / .mp4），不是資料夾：" + str(given))
    stem = given.with_suffix("") if given.suffix.lower() in {".json", ".csv", ".mp4"} else given
    folder = stem.parent if stem.parent.as_posix() not in ("", ".") else Path.cwd()
    if not given.is_absolute() and given.parent.as_posix() in ("", "."):
        folder = Path.cwd()
        stem = folder / stem.name
    json_path = stem.with_suffix(".json")
    csv_path = stem.with_suffix(".csv")
    mp4_path = stem.with_suffix(".mp4")
    if json_path.is_file():
        info = load_json(json_path)
        folder = json_path.parent
        csv_name = info.get("csv") or csv_path.name
        mp4_name = info.get("mp4") or mp4_path.name
        csv_path = folder / csv_name
        mp4_path = folder / mp4_name
        stem = json_path.with_suffix("")
    return {
        "stem": stem.name,
        "folder": folder,
        "json": json_path,
        "csv": csv_path,
        "mp4": mp4_path,
    }


def load_json(path: Path) -> dict:
    try:
        with path.open(encoding="utf-8") as handle:
            info = json.load(handle)
    except FileNotFoundError as exc:
        raise TakeError("找不到 JSON：" + str(path)) from exc
    except json.JSONDecodeError as exc:
        raise IncompleteTake("JSON 還讀不完整：" + str(path)) from exc
    if not isinstance(info, dict) or info.get("format") != "polaris-cam-motion":
        raise TakeError("不是 polaris-cam-motion 的 take：" + str(path))
    return info


def load_csv(path: Path) -> list[dict]:
    try:
        with path.open(newline="", encoding="utf-8") as handle:
            rows = list(csv.DictReader(handle))
    except FileNotFoundError as exc:
        raise TakeError("找不到 CSV：" + str(path)) from exc
    if not rows:
        raise IncompleteTake("CSV 沒有畫格：" + str(path))
    from .metrics import GIVEN_KEYS, row_has_numbers

    for i, row in enumerate(rows):
        if not row_has_numbers(row, GIVEN_KEYS):
            raise IncompleteTake("CSV 第 %d 列座標或角度欄是空的，take 可能還在寫" % (i + 1))
    return rows


def file_sizes(paths: list[Path]) -> tuple[int, ...]:
    return tuple(p.stat().st_size for p in paths)


def default_motion_dir() -> Path:
    """The takes' folder as the Viewer picks it (viewer.cpp motion_folder()):
    <POLARIS_CAM_SETTINGS>\\motion when that is set; else polaris-cam.ini's
    [motion] output_dir when it is a local absolute path on a disk that is
    there; else %LOCALAPPDATA%\\Polaris Cam\\motion. polaris-cam.ini is only
    read, never written or created."""
    from .config import configured_output_dir, settings_folder_override

    override = settings_folder_override()
    if override is not None:
        return override / "motion"
    configured = configured_output_dir()
    if configured is not None:
        return configured
    local = Path.home() / "AppData" / "Local"
    env = __import__("os").environ.get("LOCALAPPDATA")
    root = Path(env) if env else local
    return root / "Polaris Cam" / "motion"


def output_paths(stem: str, folder: Path) -> dict:
    return {
        "report_json": folder / f"{stem}.report.json",
        "report_md": folder / f"{stem}.report.md",
        "contact": folder / f"{stem}.contact.jpg",
    }
