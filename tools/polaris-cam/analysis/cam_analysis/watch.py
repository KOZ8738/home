# Polaris Cam motion-take analysis: watch the motion folder.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import time
from pathlib import Path

from .config import load_thresholds
from .pipeline import analyze_take
from .take_io import IncompleteTake, default_motion_dir, output_paths


def _complete(json_path: Path) -> bool:
    return json_path.with_suffix(".csv").is_file() and json_path.with_suffix(".mp4").is_file()


def _trio(json_path: Path) -> list[Path]:
    return [json_path, json_path.with_suffix(".csv"), json_path.with_suffix(".mp4")]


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


def needs_analysis(json_path: Path, force: bool = False, out_dir: Path | None = None) -> bool:
    if force:
        return True
    folder = Path(out_dir) if out_dir else json_path.parent
    outs = output_paths(json_path.stem, folder)
    report = outs["report_json"]
    if not report.is_file():
        return True
    newest_in = max(p.stat().st_mtime for p in _trio(json_path) if p.is_file())
    return report.stat().st_mtime < newest_in


def iter_takes(folder: Path) -> list[Path]:
    if not folder.is_dir():
        return []
    takes = []
    for path in sorted(folder.glob("take-*.json")):
        if path.name.endswith(".report.json"):
            continue
        takes.append(path)
    return takes


def watch_folder(
    folder: str | Path | None = None,
    *,
    config_path: str | Path | None = None,
    out_dir: str | Path | None = None,
    once: bool = False,
    force: bool = False,
    log=print,
) -> None:
    thresholds = load_thresholds(config_path)
    root = Path(folder) if folder else default_motion_dir()
    dest = Path(out_dir) if out_dir else None
    poll = float(thresholds["watch"]["poll_seconds"])
    stable = float(thresholds["watch"]["stable_seconds"])
    once_timeout = float(thresholds["watch"].get("once_timeout_seconds", 30))
    log("監看 %s" % root)
    if dest:
        log("報告寫到 %s" % dest)
    seen_fail = {}
    forced_done = set()
    started = time.time()
    while True:
        root.mkdir(parents=True, exist_ok=True)
        pending = False
        for json_path in iter_takes(root):
            if not _complete(json_path):
                pending = True
                continue
            force_this = force and json_path.name not in forced_done
            if not needs_analysis(json_path, force=force_this, out_dir=dest):
                continue
            trio = _trio(json_path)
            if not _stable(trio, stable):
                pending = True
                continue
            try:
                result = analyze_take(
                    json_path,
                    config_path=config_path,
                    out_dir=dest,
                    require_complete=True,
                )
                log("%s  %s" % (json_path.name, result["summary"]))
                seen_fail.pop(json_path.name, None)
                if force_this:
                    forced_done.add(json_path.name)
            except KeyboardInterrupt:
                raise
            except IncompleteTake as exc:
                pending = True
                message = "%s  還在寫：%s" % (json_path.name, exc)
                if seen_fail.get(json_path.name) != str(exc):
                    log(message)
                    seen_fail[json_path.name] = str(exc)
            except Exception as exc:  # noqa: BLE001 — keep watching later takes
                pending = True
                message = "%s  分析失敗：%s" % (json_path.name, exc)
                if seen_fail.get(json_path.name) != str(exc):
                    log(message)
                    seen_fail[json_path.name] = str(exc)
        if once:
            if not pending or (time.time() - started) >= once_timeout:
                return
            time.sleep(poll)
            continue
        time.sleep(poll)
