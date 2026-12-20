# Polaris Cam motion-take analysis: PASS / WARN / FAIL.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

from .metrics import grade_high, grade_low, raise_level


def judge(metrics: dict, thresholds: dict) -> dict:
    pose = thresholds["pose"]
    timing = thresholds["timing"]
    frames = thresholds["frames"]
    flow = thresholds["flow"]
    start = thresholds["start"]
    generation = thresholds["generation"]

    level = "PASS"
    reasons = []
    # 定點錄影 (path=fixed): the camera does not move by design. Pictures alike
    # one after another and no optical flow are what it should give.
    fixed = metrics.get("path_kind") == "fixed"

    def add(new_level: str | None, text: str):
        nonlocal level
        if not new_level:
            return
        level = raise_level(level, new_level)
        reasons.append("%s：%s" % (new_level, text))

    counts = metrics.get("frame_count") or {}
    json_n, csv_n, mp4_n = counts.get("json"), counts.get("csv"), counts.get("mp4")
    if int(frames.get("require_matching_frame_counts") or 0):
        if None not in (json_n, csv_n, mp4_n) and len({json_n, csv_n, mp4_n}) != 1:
            add("FAIL", "畫格數不一致（json %s、csv %s、mp4 %s）" % (json_n, csv_n, mp4_n))

    missing_frac = metrics.get("missing_readback_fraction")
    missing_n = metrics.get("missing_readback")
    rows_n = metrics.get("readback_rows") or csv_n or 0
    if missing_frac is None and rows_n:
        missing_frac = (missing_n or 0) / float(rows_n)
    if rows_n and (metrics.get("position_error_m") or {}).get("count") == 0:
        add("FAIL", "沒有任何一列讀回，不能判定位置與角度")
    else:
        add(
            grade_high(
                missing_frac,
                pose.get("missing_readback_warn", 0.10),
                pose.get("missing_readback_fail", 0.50),
            ),
            "讀回缺列 %s / %s" % (missing_n, rows_n),
        )

    pos_max = ((metrics.get("position_error_m") or {}).get("max"))
    add(grade_high(pos_max, pose["position_warn_m"], pose["position_fail_m"]),
        "位置誤差最大 %.4f m" % (pos_max or 0))

    pitch_max = ((metrics.get("pitch_agree_deg") or {}).get("max"))
    add(grade_high(pitch_max, pose["angle_warn_deg"], pose["angle_fail_deg"]),
        "俯仰最大差 %.4f°" % (pitch_max or 0))

    head_max = ((metrics.get("heading_agree_deg") or {}).get("max"))
    add(grade_high(head_max, pose["angle_warn_deg"], pose["angle_fail_deg"]),
        "航向最大差 %.4f°" % (head_max or 0))

    bank_max = ((metrics.get("bank_agree_deg") or {}).get("max"))
    add(grade_high(bank_max, pose["angle_warn_deg"], pose["angle_fail_deg"]),
        "橫滾最大差 %.4f°" % (bank_max or 0))

    latency = metrics.get("latency_pictures")
    add(grade_high(latency, timing["latency_warn_pictures"], timing["latency_fail_pictures"]),
        "延遲 %s 張" % latency)

    enc = metrics.get("encoder_failures") or 0
    if enc >= frames["encoder_fail_count"]:
        add("FAIL", "編碼失敗 %s 次" % enc)

    fg = metrics.get("frame_generation") or {}
    if fg.get("on"):
        add(str(generation.get("frame_generation_on") or "fail").upper(),
            "畫格生成為開（%s）" % (fg.get("setting") or "on"))

    dups = metrics.get("duplicate_frame_count") or 0
    if not fixed:
        add(grade_high(dups, frames["duplicate_warn"], frames["duplicate_fail"]),
            "重複畫格 %s 張" % dups)

    bw = (metrics.get("black_frame_count") or 0) + (metrics.get("white_frame_count") or 0)
    if bw >= frames["black_white_fail"]:
        add("FAIL", "全黑／全白畫格 %s 張" % bw)

    corr = metrics.get("flow_command_correlation")
    if fixed:
        pass  # nothing commanded to move: no correlation to have
    elif corr is None:
        add("WARN", "光流與指令相關係數算不出來")
    else:
        add(grade_low(corr, flow["corr_warn"], flow["corr_fail"]),
            "光流與指令相關係數 %.3f" % corr)

    occ = metrics.get("start_occlusion") or {}
    if occ.get("occluded") and (fixed or occ.get("fixed")):
        # A flat fixed view may be the shot itself: a look at the contact sheet, never a FAIL.
        add("WARN", occ.get("reason") or "定點畫面大片單色，請看縮圖確認")
    elif occ.get("occluded"):
        frac = 0.0
        total = mp4_n or json_n or 0
        if total:
            frac = (occ.get("occluded_frames") or 0) / float(total)
        default = str(start.get("start_occluded_level") or "warn").upper()
        occ_level = "FAIL" if frac >= float(start["occluded_fail_fraction"]) else default
        add(occ_level, "起點被遮擋（%s）" % (occ.get("reason") or "前段異常"))

    # The aircraft's own place against where the views were marked: another
    # stand or heading makes a take that cannot be put together with the rest.
    motion = thresholds.get("motion") or {}
    world_warn = float(motion.get("world_off_warn_m", 2.0) or 0)
    world_fail = float(motion.get("world_off_fail_m", 20.0) or 0)
    world_off = metrics.get("max_world_off_m")
    if isinstance(world_off, (int, float)) and not isinstance(world_off, bool):
        if world_fail > 0 and world_off > world_fail:
            add("FAIL", "飛機機位與當初取景偏移 %.1f 公尺，可能在不同停機坪或航向，不要拿這段合成" % world_off)
        elif world_warn > 0 and world_off > world_warn:
            add("WARN", "飛機機位與當初取景偏移 %.1f 公尺（超過 %.1f 公尺），請確認是同一個停機坪與航向" % (world_off, world_warn))

    if not reasons:
        reasons.append("各項都在門檻內")

    cleaned = []
    for text in reasons:
        for prefix in ("FAIL：", "WARN：", "PASS："):
            if text.startswith(prefix):
                text = text[len(prefix) :]
                break
        cleaned.append(text)
    if level == "PASS":
        summary = "PASS：各項都在門檻內"
    else:
        summary = "%s：%s" % (level, "；".join(cleaned))
    return {"verdict": level, "reasons": reasons, "summary": summary}
