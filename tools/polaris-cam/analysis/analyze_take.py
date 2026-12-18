#!/usr/bin/env python3
# Polaris Cam: analyse one motion-control take, or watch for new ones.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
#   python analyze_take.py take-YYYYMMDD-HHMMSS.json
#   python analyze_take.py --watch
#
# Reads the take's .json and the .csv / .mp4 beside it. Writes
# take-….report.json, take-….report.md and take-….contact.jpg next to the take
# (or into --out-dir). Does not change the recorder.

from __future__ import annotations

import argparse
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from cam_analysis.config import default_config_path  # noqa: E402
from cam_analysis.pipeline import analyze_take  # noqa: E402
from cam_analysis.take_io import TakeError, default_motion_dir  # noqa: E402
from cam_analysis.watch import watch_folder  # noqa: E402

EXIT = {"PASS": 0, "WARN": 1, "FAIL": 2}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="分析 Polaris Cam 運動控制 take，或監看新 take。")
    parser.add_argument("take", nargs="?", help="take 的 .json（也可給同名 .csv / .mp4 / 檔名主幹）")
    parser.add_argument("--watch", action="store_true", help="監看資料夾，有新 take 就分析")
    parser.add_argument("--dir", dest="watch_dir", help="監看的資料夾（預設跟 Viewer 一樣：polaris-cam.ini [motion] output_dir，沒設時 %%LOCALAPPDATA%%\\Polaris Cam\\motion）")
    parser.add_argument("--config", default=str(default_config_path()), help="門檻設定檔")
    parser.add_argument("--out-dir", help="報告輸出資料夾（預設與 take 同資料夾）")
    parser.add_argument("--force", action="store_true", help="監看時每份 take 最多強制重做一次")
    parser.add_argument("--once", action="store_true", help="監看模式等到這輪 take 穩定或逾時後結束")
    args = parser.parse_args(argv)

    if args.watch:
        folder = Path(args.watch_dir) if args.watch_dir else default_motion_dir()
        try:
            watch_folder(
                folder,
                config_path=args.config,
                out_dir=args.out_dir,
                once=args.once,
                force=args.force,
            )
        except KeyboardInterrupt:
            print("已停止監看")
        return 0

    if not args.take:
        parser.error("請給 take 路徑，或使用 --watch")

    try:
        result = analyze_take(args.take, config_path=args.config, out_dir=args.out_dir)
    except TakeError as exc:
        print("FAIL：%s" % exc, file=sys.stderr)
        return 3
    except Exception as exc:  # noqa: BLE001 — CLI surface
        print("FAIL：分析失敗：%s" % exc, file=sys.stderr)
        return 3

    print(result["summary"])
    print(result["report_json"])
    print(result["report_md"])
    print(result["contact"])
    return EXIT.get(result["verdict"], 3)


if __name__ == "__main__":
    sys.exit(main())
