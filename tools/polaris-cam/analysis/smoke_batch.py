#!/usr/bin/env python3
# Polaris Cam 0.3.12: one-click five-take smoke batch, and a batch's summary table.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
#   python smoke_batch.py submit                       5 段工作檔（讀 polaris-cam.ini，只讀）
#   python smoke_batch.py submit --template views.json 改用取景範本
#   python smoke_batch.py submit --export-template views.json   把 ini 的取景匯出成範本（不排工作）
#   python smoke_batch.py submit --init-template views.json     產生空白範本（不排工作）
#   python smoke_batch.py summary [--batch-id <id>]    總表（batch\reports\<batch_id>.summary.md / .json）
#
# batch_run.py smoke / batch_run.py summary are the same commands.

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from cam_analysis.atomic import configure_utf8_stdio  # noqa: E402
from cam_analysis.batch import BatchError  # noqa: E402
from cam_analysis.smoke import (  # noqa: E402
    default_ini_path,
    export_template,
    init_template,
    submit_smoke,
    summarize_batch,
)


def add_submit_arguments(parser: argparse.ArgumentParser) -> None:
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--ini", help="polaris-cam.ini（預設 %%APPDATA%%\\Polaris Cam\\polaris-cam.ini；只讀，不會改它）")
    source.add_argument("--template", help="改從取景範本 JSON 讀取景（不讀 ini）")
    parser.add_argument("--export-template", metavar="OUT", help="只把 ini 的取景匯出成範本 JSON，不排工作")
    parser.add_argument("--init-template", metavar="OUT", help="只產生空白取景範本 JSON，不排工作")
    parser.add_argument("--batch-id", help="批次編號（預設 batch-<日期>-<時間>）")
    parser.add_argument("--seconds", help="每段秒數（不給就照 polaris-cam.ini）")
    parser.add_argument("--orbit-sweep", help="繞圈角度，-360～360、不可為 0（不給就照 polaris-cam.ini）")


def add_summary_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--batch-id", help="批次編號（不給就用最新的一批）")


def run_submit(args: argparse.Namespace, motion_dir: str | None) -> dict:
    if args.export_template and args.init_template:
        raise BatchError("--export-template 和 --init-template 一次只能用一個")
    if args.export_template:
        if args.template:
            raise BatchError("--export-template 讀的是 polaris-cam.ini，不能和 --template 一起用")
        result = export_template(args.export_template, ini_path=args.ini)
        result["command"] = "export-template"
        return result
    if args.init_template:
        result = init_template(args.init_template, ini_path=args.ini)
        result["command"] = "init-template"
        return result
    result = submit_smoke(
        ini_path=args.ini,
        template_path=args.template,
        motion_dir=motion_dir,
        batch_id=args.batch_id,
        seconds=args.seconds,
        orbit_sweep=args.orbit_sweep,
    )
    result["command"] = "submit"
    return result


def run_summary(args: argparse.Namespace, motion_dir: str | None) -> dict:
    result = summarize_batch(args.batch_id, motion_dir=motion_dir)
    result["command"] = "summary"
    return result


def print_result(payload: dict, as_json: bool) -> None:
    if as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return
    if payload.get("ok") is False:
        print("FAIL：%s" % payload.get("error"), file=sys.stderr)
        return
    command = payload.get("command")
    if command == "submit":
        print("已排入 5 段測試（batch_id=%s）：" % payload.get("batch_id"))
        for job in payload.get("jobs") or []:
            print("  %s  %s" % (job.get("label"), job.get("queue_ini")))
        print("取景來源：%s（%s），曲線關鍵點 %s 個" % (payload.get("source"), payload.get("encoding"), payload.get("keys")))
        for warning in payload.get("warnings") or []:
            print("注意：%s" % warning)
        print("下一步：在 polaris-cam.exe 點「運動控制：執行批次佇列（batch）」。")
        print("錄完的總表：%s" % payload.get("summary_md"))
        print("（開著 batch_run.py watch 會自動產生；沒開的話錄完跑 python smoke_batch.py summary）")
        return
    if command == "export-template":
        print("已匯出取景範本：%s（來源 %s，曲線關鍵點 %s 個）" % (payload.get("template"), payload.get("source"), payload.get("keys")))
        for warning in payload.get("warnings") or []:
            print("注意：%s" % warning)
        return
    if command == "init-template":
        print("已產生空白取景範本：%s（填好後用 --template 排工作）" % payload.get("template"))
        return
    if command == "summary":
        print(payload.get("text"))
        for row in payload.get("rows") or []:
            print(
                "  %s. %s  %s  %s  %s  取景重現 %s  %s  [%s]"
                % (
                    row.get("index"),
                    row.get("label"),
                    row.get("path_mode"),
                    row.get("recorded"),
                    row.get("verdict"),
                    row.get("reproduced"),
                    row.get("reason"),
                    row.get("files"),
                )
            )
        print("總表：%s" % payload.get("summary_md"))
        print("JSON：%s" % payload.get("summary_json"))
        return
    print(json.dumps(payload, ensure_ascii=False, indent=2))


def main(argv: list[str] | None = None) -> int:
    configure_utf8_stdio()
    parser = argparse.ArgumentParser(description="Polaris Cam 0.3.12 一鍵 5 段批次測試與總表。")
    parser.add_argument("--motion-dir", help="motion 根目錄（預設跟 Viewer 一樣：polaris-cam.ini [motion] output_dir，沒設時 %%LOCALAPPDATA%%\\Polaris Cam\\motion）")
    parser.add_argument("--json", action="store_true", help="以 JSON 輸出")
    sub = parser.add_subparsers(dest="command", required=True)

    submit = sub.add_parser("submit", help="用記下的取景排 5 段工作檔（ini 只讀）")
    add_submit_arguments(submit)
    submit.add_argument("--motion-dir", default=argparse.SUPPRESS, help=argparse.SUPPRESS)
    submit.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help=argparse.SUPPRESS)

    summary = sub.add_parser("summary", help="彙整 batch\\done 的結果成總表")
    add_summary_arguments(summary)
    summary.add_argument("--motion-dir", default=argparse.SUPPRESS, help=argparse.SUPPRESS)
    summary.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help=argparse.SUPPRESS)

    args = parser.parse_args(argv)
    as_json = bool(getattr(args, "json", False))
    try:
        if args.command == "submit":
            print_result(run_submit(args, args.motion_dir), as_json)
            return 0
        if args.command == "summary":
            print_result(run_summary(args, args.motion_dir), as_json)
            return 0
    except BatchError as exc:
        print_result({"ok": False, "error": str(exc), "command": args.command}, as_json)
        return 1
    except Exception as exc:  # noqa: BLE001 — CLI surface
        print_result({"ok": False, "error": str(exc), "command": args.command}, as_json)
        return 3
    parser.error("未知命令")
    return 2


__all__ = ["add_submit_arguments", "add_summary_arguments", "default_ini_path", "main", "print_result", "run_submit", "run_summary"]

if __name__ == "__main__":
    sys.exit(main())
