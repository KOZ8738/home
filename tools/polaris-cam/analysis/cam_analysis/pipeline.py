# Polaris Cam motion-take analysis: one take in, reports out.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

from pathlib import Path

from .config import load_thresholds
from .metrics import command_steps, json_number, latency_pictures, path_kind, pearson, picture_refs, pose_errors, world_offsets
from .report import write_json, write_markdown
from .take_io import IncompleteTake, TakeError, file_sizes, load_csv, load_json, output_paths, resolve_take
from .verdict import judge
from .video import inspect_video, start_occlusion, write_contact_sheet


def _clean(value):
    if isinstance(value, float):
        return round(value, 6)
    if isinstance(value, dict):
        return {k: _clean(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_clean(v) for v in value]
    return value


def analyze_take(
    take_path: str | Path,
    *,
    config_path: str | Path | None = None,
    out_dir: str | Path | None = None,
    require_complete: bool = False,
) -> dict:
    paths = resolve_take(take_path)
    if not paths["json"].is_file():
        raise TakeError("找不到 JSON：" + str(paths["json"]))
    if not paths["csv"].is_file():
        raise TakeError("找不到 CSV：" + str(paths["csv"]))
    if not paths["mp4"].is_file():
        raise TakeError("找不到 MP4：" + str(paths["mp4"]))

    trio = [paths["json"], paths["csv"], paths["mp4"]]
    sizes_before = file_sizes(trio)

    thresholds = load_thresholds(config_path)
    info = load_json(paths["json"])
    rows = load_csv(paths["csv"])
    json_frames = int(info.get("frames") or 0)
    if json_frames and len(rows) != json_frames:
        raise IncompleteTake("CSV 列數 %d 與 JSON frames %d 不符，take 可能還在寫" % (len(rows), json_frames))

    angle_scale = float(thresholds.get("flow", {}).get("angle_metres_per_deg", 0.05))
    steps = command_steps(rows, angle_metres_per_deg=angle_scale)
    video = inspect_video(paths["mp4"], thresholds, steps, expected_frames=json_frames or len(rows))
    if json_frames and video["decoded_frames"] != json_frames:
        raise IncompleteTake(
            "MP4 解出 %d 張，JSON frames 是 %d，take 可能還在寫" % (video["decoded_frames"], json_frames)
        )

    poses = pose_errors(rows)
    corr = pearson(video["flow_for_corr"], video["command_steps"])
    occ = start_occlusion(video, rows, info, thresholds)

    dest = Path(out_dir) if out_dir else paths["folder"]
    dest.mkdir(parents=True, exist_ok=True)
    outs = output_paths(paths["stem"], dest)
    contact_bytes = write_contact_sheet(outs["contact"], video["contact_frames"], thresholds)

    metrics = {
        "position_error_m": poses["position_m"],
        "pitch_agree_deg": poses["pitch_deg"],
        "heading_agree_deg": poses["heading_deg"],
        "bank_agree_deg": poses["bank_deg"],
        "missing_readback": poses["missing_readback"],
        "missing_readback_fraction": poses["missing_readback_fraction"],
        "readback_rows": poses["rows"],
        "json_readback": info.get("readback") or {},
        "latency_pictures": latency_pictures(info),
        "latency_ms": json_number(info, "response", "latency_ms"),
        "frame_count": {
            "json": json_frames,
            "csv": len(rows),
            "mp4": video["decoded_frames"],
        },
        "encoder_failures": int(json_number(info, "recorded", "encoder_failures", default=0) or 0),
        "frame_generation": info.get("frame_generation") or {},
        "duplicate_frame_count": len(video["duplicate_frames"]),
        "duplicate_frames": picture_refs(video["duplicate_frames"]),
        "black_frame_count": len(video["black_frames"]),
        "black_frames": picture_refs(video["black_frames"]),
        "white_frame_count": len(video["white_frames"]),
        "white_frames": picture_refs(video["white_frames"]),
        "flow_command_correlation": corr,
        "start_occluded": bool(occ["occluded"]),
        "start_occlusion": occ,
        "contact_frames": picture_refs(video["contact_indices"]),
        "contact_bytes": contact_bytes,
        "polaris_cam": info.get("polaris_cam"),
        "fps": info.get("fps"),
        "path_kind": path_kind(info),
        **world_offsets(info),
    }
    judged = judge(metrics, thresholds)
    payload = {
        "format": "polaris-cam-motion-report",
        "format_version": 1,
        "take": paths["stem"],
        "source": {
            "json": str(paths["json"]),
            "csv": str(paths["csv"]),
            "mp4": str(paths["mp4"]),
        },
        "metrics": _clean(metrics),
        "verdict": judged["verdict"],
        "reasons": judged["reasons"],
        "summary": judged["summary"],
        "report_json": str(outs["report_json"]),
        "report_md": str(outs["report_md"]),
        "contact": str(outs["contact"]),
    }

    sizes_after = file_sizes(trio)
    if sizes_after != sizes_before:
        for key in ("report_json", "report_md", "contact"):
            if outs[key].is_file():
                outs[key].unlink()
        raise IncompleteTake("分析期間來源檔大小改變，這輪不寫報告")

    write_json(outs["report_json"], payload)
    write_markdown(outs["report_md"], payload)
    return payload
