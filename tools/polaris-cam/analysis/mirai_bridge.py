#!/usr/bin/env python3
# Polaris Cam MIRAI bridge: pending notifications, batch status, pass/rerecord.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
#   python mirai_bridge.py list-pending --json
#   python mirai_bridge.py mark-notified --notification-id <id> --json
#   python mirai_bridge.py batch-status --json
#   python mirai_bridge.py decide --job-id <id> --decision pass --json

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
from cam_analysis.mirai import (  # noqa: E402
    batch_status,
    decide,
    list_pending,
    mark_notified,
    parse_overrides,
)


class JsonArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        configure_utf8_stdio()
        text = str(message or "")
        code = 2 if "invalid choice" in text or "unknown" in text.lower() else 1
        payload = {"ok": False, "error": text, "command": None}
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
        raise SystemExit(code)


def _emit(payload: dict, code: int) -> int:
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return code


def main(argv: list[str] | None = None) -> int:
    configure_utf8_stdio()
    parser = JsonArgumentParser(description="Polaris Cam MIRAI 可呼叫介面（JSON）。")
    parser.add_argument("--motion-dir", help="motion 根目錄（預設跟 Viewer 一樣：polaris-cam.ini [motion] output_dir，沒設時 %%LOCALAPPDATA%%\\Polaris Cam\\motion）")
    parser.add_argument("--json", action="store_true", help="機器可讀 JSON（本工具一律輸出 JSON）")
    sub = parser.add_subparsers(dest="command", required=True, parser_class=JsonArgumentParser)

    pending = sub.add_parser("list-pending", help="列出尚未通知的 outbox 事件")
    pending.add_argument("--motion-dir", default=argparse.SUPPRESS, help=argparse.SUPPRESS)
    pending.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help=argparse.SUPPRESS)

    marked = sub.add_parser("mark-notified", help="標記通知已送出（冪等）")
    marked.add_argument("--notification-id", required=True)
    marked.add_argument("--message-id", dest="message_id")
    marked.add_argument("--motion-dir", default=argparse.SUPPRESS, help=argparse.SUPPRESS)
    marked.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help=argparse.SUPPRESS)

    status = sub.add_parser("batch-status", help="查詢批次與各 shot 狀態")
    status.add_argument("--batch-id")
    status.add_argument("--motion-dir", default=argparse.SUPPRESS, help=argparse.SUPPRESS)
    status.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help=argparse.SUPPRESS)

    decide_p = sub.add_parser("decide", help="對已出結果的 job 判定過或重錄")
    decide_p.add_argument("--job-id", required=True)
    decide_p.add_argument("--decision", required=True)
    decide_p.add_argument("--by")
    decide_p.add_argument("--note")
    decide_p.add_argument("--override", action="append", default=[], help="重錄時覆寫 motion 鍵，格式 key=val")
    decide_p.add_argument("--force", action="store_true", help="已排過重錄時仍再排一次，或強制把失敗 job 判過")
    decide_p.add_argument("--motion-dir", default=argparse.SUPPRESS, help=argparse.SUPPRESS)
    decide_p.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help=argparse.SUPPRESS)

    args = parser.parse_args(argv)
    motion_dir = args.motion_dir

    try:
        if args.command == "list-pending":
            return _emit(list_pending(motion_dir), 0)
        if args.command == "mark-notified":
            return _emit(
                mark_notified(
                    args.notification_id,
                    message_id=args.message_id,
                    motion_dir=motion_dir,
                ),
                0,
            )
        if args.command == "batch-status":
            return _emit(batch_status(args.batch_id, motion_dir=motion_dir), 0)
        if args.command == "decide":
            overrides = parse_overrides(args.override)
            return _emit(
                decide(
                    args.job_id,
                    args.decision,
                    by=args.by,
                    note=args.note,
                    overrides=overrides,
                    force=args.force,
                    motion_dir=motion_dir,
                ),
                0,
            )
    except BatchError as exc:
        return _emit({"ok": False, "error": str(exc), "command": args.command}, 1)
    except Exception as exc:  # noqa: BLE001 — CLI surface
        return _emit({"ok": False, "error": str(exc), "command": args.command}, 3)
    return _emit({"ok": False, "error": "未知命令", "command": args.command}, 2)


if __name__ == "__main__":
    sys.exit(main())
