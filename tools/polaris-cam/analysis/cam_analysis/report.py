# Polaris Cam motion-take analysis: write JSON and Markdown reports.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import json
from pathlib import Path


def _fmt(value, digits=4):
    if value is None:
        return "—"
    if isinstance(value, float):
        return ("%." + str(digits) + "f") % value
    return str(value)


def write_json(path: Path, payload: dict) -> None:
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def write_markdown(path: Path, payload: dict) -> None:
    m = payload["metrics"]
    occ = m.get("start_occlusion") or {}
    fg = m.get("frame_generation") or {}
    counts = m.get("frame_count") or {}
    fixed = m.get("path_kind") == "fixed"
    lines = [
        "# %s 分析報告" % payload["take"],
        "",
        "- 位置誤差：最大 %s m，平均 %s m" % (
            _fmt((m.get("position_error_m") or {}).get("max"), 6),
            _fmt((m.get("position_error_m") or {}).get("mean"), 6),
        ),
        "- 俯仰吻合：最大差 %s°" % _fmt((m.get("pitch_agree_deg") or {}).get("max"), 4),
        "- 航向吻合：最大差 %s°" % _fmt((m.get("heading_agree_deg") or {}).get("max"), 4),
        "- 橫滾吻合：最大差 %s°" % _fmt((m.get("bank_agree_deg") or {}).get("max"), 4),
        "- 讀回缺列：%s / %s" % (m.get("missing_readback"), m.get("readback_rows")),
        "- 延遲：%s 張（%s ms）" % (
            _fmt(m.get("latency_pictures"), 0),
            _fmt(m.get("latency_ms"), 1),
        ),
        "- 畫格數：json %s / csv %s / mp4 %s" % (
            counts.get("json"), counts.get("csv"), counts.get("mp4")
        ),
        "- 編碼失敗數：%s" % m.get("encoder_failures"),
        "- 畫格生成：%s（設定 %s）" % (
            "開" if fg.get("on") else "關",
            fg.get("setting") or "—",
        ),
        "- 重複畫格數：%s" % m.get("duplicate_frame_count"),
        "- 全黑畫格數：%s" % m.get("black_frame_count"),
        "- 全白畫格數：%s" % m.get("white_frame_count"),
        "- 畫面移動與指令一致性（相關係數）：%s"
        % ("不適用（定點錄影）" if fixed else _fmt(m.get("flow_command_correlation"), 3)),
        "- 起點是否被遮擋：%s%s" % (
            "是" if occ.get("occluded") else "否",
            "（%s）" % occ.get("reason") if occ.get("reason") else "",
        ),
        "- 飛機機位與取景偏移：起點 %s m，終點 %s m" % (
            _fmt(m.get("start_world_off_m"), 2),
            _fmt(m.get("end_world_off_m"), 2),
        ),
        "- 縮圖總覽：%s" % payload.get("contact", ""),
        "",
        payload["summary"],
        "",
    ]
    if fixed:
        # 定點錄影: said first, with why two of the lines below are not graded.
        lines.insert(2, "- 路徑：定點錄影（fixed，鏡頭停在定點不動；重複畫格與光流不判）")
    path.write_text("\n".join(lines), encoding="utf-8")
