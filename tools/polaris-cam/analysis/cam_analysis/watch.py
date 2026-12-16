# Polaris Cam motion-take analysis: watch the motion folder.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import time
from pathlib import Path

from .config import load_thresholds
from .pipeline import analyze_take
from .take_io import TakeError, default_motion_dir, output_paths


def _complete(json_path: Path) -> bool:
    return json_path.with_suffix(".csv").is_file() and json_path.with_suffix(".mp4").is_file()


def _stable(paths: list[Path], seconds: float) -> bool:
    try:
        before = [p.stat().st_size for p in paths]
    except OSError:
        return False
    time.sleep(max(0.0, seconds))
    try:
        after = [p.stat().st_size for p in paths]
    except OSError:
        return False
    return before == after and all(size > 0 for size in after)


def needs_analysis(json_path: Path, force: bool = False) -> bool:
    if force:
        return True
    outs = output_paths(json_path.stem, json_path.parent)
    report = outs["report_json"]
    if not report.is_file():
        return True
    newest_in = max(p.stat().st_mtime for p in (
        json_path, json_path.with_suffix(".csv"), json_path.with_suffix(".mp4")
    ) if p.is_file())
    return report.stat().st_mtime < newest_in


def iter_takes(folder: Path) -> list[Path]:
    if not folder.is_dir():
        return []
    return sorted(folder.glob("take-*.json"))


def watch_folder(
    folder: str | Path | None = None,
    *,
    config_path: str | Path | None = None,
    once: bool = False,
    force: bool = False,
    log=print,
) -> None:
    thresholds = load_thresholds(config_path)
    root = Path(folder) if folder else default_motion_dir()
    poll = float(thresholds["watch"]["poll_seconds"])
    stable = float(thresholds["watch"]["stable_seconds"])
    log("監看 %s" % root)
    seen_fail = {}
    while True:
        root.mkdir(parents=True, exist_ok=True)
        for json_path in iter_takes(root):
            if not _complete(json_path):
                continue
            if not needs_analysis(json_path, force=force):
                continue
            trio = [json_path, json_path.with_suffix(".csv"), json_path.with_suffix(".mp4")]
            if not _stable(trio, stable):
                continue
            try:
                result = analyze_take(json_path, config_path=config_path)
                log("%s  %s" % (json_path.name, result["summary"]))
                seen_fail.pop(json_path.name, None)
            except (TakeError, OSError, RuntimeError) as exc:
                message = "%s  分析失敗：%s" % (json_path.name, exc)
                if seen_fail.get(json_path.name) != str(exc):
                    log(message)
                    seen_fail[json_path.name] = str(exc)
        if once:
            return
        time.sleep(poll)
