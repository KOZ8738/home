#!/usr/bin/env python3
# Polaris Cam: submit a motion batch, watch Viewer results, stop a run.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
#   python batch_run.py submit --list shots.json
#   python batch_run.py watch            [--no-auto-retry]
#   python batch_run.py process-once     [--no-auto-retry]
#   python batch_run.py stop
#   python batch_run.py smoke      (= smoke_batch.py submit: five 0.3.12 takes from the marked views)
#   python batch_run.py summary    (= smoke_batch.py summary: a batch's table, made from the files)

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from cam_analysis.atomic import configure_utf8_stdio  # noqa: E402
from cam_analysis.batch import (  # noqa: E402
    BatchError,
    set_stop_flag,
    submit_batch,
    watch_batch,
)
from cam_analysis.config import default_config_path  # noqa: E402
from smoke_batch import (  # noqa: E402
    add_submit_arguments,
    add_summary_arguments,
    print_result,
    run_submit,
    run_summary,
)


def _print(payload: dict, as_json: bool) -> None:
    if as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return
    if payload.get("ok") is False:
        print("FAIL：%s" % payload.get("error"), file=sys.stderr)
        return
    command = payload.get("command")
    if command == "submit":
        print("batch_id=%s" % payload.get("batch_id"))
        for job in payload.get("jobs") or []:
            print("%s  %s" % (job.get("job_id"), job.get("queue_ini")))
        print(payload.get("state_json"))
        return
    if command in {"watch", "process-once"}:
        counts = payload.get("counts") or {}
        print(
            "processed=%s skipped=%s pending=%s errors=%s reaped=%s alerts=%s"
            % (
                counts.get("processed"),
                counts.get("skipped"),
                counts.get("pending"),
                counts.get("errors"),
                counts.get("reaped", 0),
                counts.get("alerts", 0),
            )
        )
        return
    if command == "stop":
        if payload.get("cleared"):
            print("已清除 %s" % payload.get("stop_flag"))
            if payload.get("reset_batches"):
                print("熔斷計數已歸零：%s" % "、".join(payload["reset_batches"]))
        else:
            print("已寫入 %s" % payload.get("stop_flag"))
        if payload.get("start_flag_released"):
            print("已收回自動重錄寫的 start.flag：%s" % "、".join(payload["start_flag_released"]))
        return
    print(json.dumps(payload, ensure_ascii=False, indent=2))


def main(argv: list[str] | None = None) -> int:
    configure_utf8_stdio()
    parser = argparse.ArgumentParser(description="Polaris Cam 批次排程：提交、監看、停止。")
    parser.add_argument(
        "--motion-dir",
        help="motion 根目錄（預設跟 Viewer 一樣：polaris-cam.ini [motion] output_dir，沒設時 %%LOCALAPPDATA%%\\Polaris Cam\\motion）",
    )
    parser.add_argument("--json", action="store_true", help="以 JSON 輸出")
    sub = parser.add_subparsers(dest="command", required=True)

    submit = sub.add_parser("submit", help="讀批次清單並寫入 queue/*.ini")
    submit.add_argument("--list", required=True, dest="list_path", help="批次清單 JSON")
    submit.add_argument("--motion-dir", default=argparse.SUPPRESS, help=argparse.SUPPRESS)
    submit.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help=argparse.SUPPRESS)

    watch = sub.add_parser("watch", help="監看 done/*.result.json 並自動分析")
    watch.add_argument("--config", default=str(default_config_path()), help="門檻設定檔")
    watch.add_argument("--once", action="store_true", help="處理到沒有未完成項目或逾時後結束")
    watch.add_argument("--no-auto-retry", action="store_true", help="不自動重錄（預設：MSFS／視窗／Viewer 造成的第 1 次失敗自動重錄一次）")
    watch.add_argument("--motion-dir", default=argparse.SUPPRESS, help=argparse.SUPPRESS)
    watch.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help=argparse.SUPPRESS)

    once = sub.add_parser("process-once", help="處理目前已出現的結果檔後結束")
    once.add_argument("--config", default=str(default_config_path()), help="門檻設定檔")
    once.add_argument("--no-auto-retry", action="store_true", help="不自動重錄（預設：MSFS／視窗／Viewer 造成的第 1 次失敗自動重錄一次）")
    once.add_argument("--motion-dir", default=argparse.SUPPRESS, help=argparse.SUPPRESS)
    once.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help=argparse.SUPPRESS)

    stop = sub.add_parser("stop", help="寫入或清除 batch/stop.flag")
    stop.add_argument("--clear", action="store_true", help="清除 stop.flag")
    stop.add_argument("--motion-dir", default=argparse.SUPPRESS, help=argparse.SUPPRESS)
    stop.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help=argparse.SUPPRESS)

    smoke = sub.add_parser("smoke", help="用記下的取景排 5 段 0.3.12 測試（同 smoke_batch.py submit）")
    add_submit_arguments(smoke)
    smoke.add_argument("--motion-dir", default=argparse.SUPPRESS, help=argparse.SUPPRESS)
    smoke.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help=argparse.SUPPRESS)

    summary = sub.add_parser("summary", help="彙整批次結果成總表（同 smoke_batch.py summary）")
    add_summary_arguments(summary)
    summary.add_argument("--motion-dir", default=argparse.SUPPRESS, help=argparse.SUPPRESS)
    summary.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help=argparse.SUPPRESS)

    args = parser.parse_args(argv)
    as_json = bool(getattr(args, "json", False))
    motion_dir = args.motion_dir

    try:
        if args.command == "submit":
            result = submit_batch(args.list_path, motion_dir=motion_dir)
            result["command"] = "submit"
            _print(result, as_json)
            return 0
        if args.command == "watch":
            try:
                counts = watch_batch(
                    motion_dir=motion_dir,
                    config_path=args.config,
                    once=args.once,
                    log=(lambda *_: None) if as_json else print,
                    auto_retry=not args.no_auto_retry,
                )
            except KeyboardInterrupt:
                if as_json:
                    _print({"ok": True, "command": "watch", "stopped": True, "counts": {}}, True)
                else:
                    print("已停止監看")
                return 0
            if args.once:
                _print({"ok": True, "command": "watch", "counts": counts}, as_json)
            return 0
        if args.command == "process-once":
            counts = watch_batch(
                motion_dir=motion_dir,
                config_path=args.config,
                once=True,
                log=(lambda *_: None) if as_json else print,
                auto_retry=not args.no_auto_retry,
            )
            _print({"ok": True, "command": "process-once", "counts": counts}, as_json)
            return 0
        if args.command == "smoke":
            print_result(run_submit(args, motion_dir), as_json)
            return 0
        if args.command == "summary":
            print_result(run_summary(args, motion_dir), as_json)
            return 0
        if args.command == "stop":
            result = set_stop_flag(motion_dir, clear=args.clear)
            result["command"] = "stop"
            _print(result, as_json)
            return 0
    except BatchError as exc:
        _print({"ok": False, "error": str(exc), "command": args.command}, as_json)
        return 1
    except Exception as exc:  # noqa: BLE001 — CLI surface
        _print({"ok": False, "error": str(exc), "command": args.command}, as_json)
        return 3
    parser.error("未知命令")
    return 2


if __name__ == "__main__":
    sys.exit(main())
