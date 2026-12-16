# Polaris Cam motion-take analysis: pictures, flow, contact sheet.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np

from .metrics import even_indices


def _open(path: Path) -> cv2.VideoCapture:
    capture = cv2.VideoCapture(str(path))
    if not capture.isOpened():
        raise RuntimeError("打不開 MP4：" + str(path))
    return capture


def inspect_video(path: Path, thresholds: dict, command_steps: list[float]) -> dict:
    """Decode the take once: duplicates, black/white, flow, start look, contact frames."""
    frames_cfg = thresholds["frames"]
    flow_cfg = thresholds["flow"]
    start_cfg = thresholds["start"]
    contact_cfg = thresholds["contact"]

    capture = _open(path)
    reported = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    flow_width = max(64, int(flow_cfg["flow_width"]))
    prev_full = None
    prev_small = None
    duplicates = []
    black = []
    white = []
    flow_mags = [0.0]
    luma_std = []
    mono_frac = []
    luma_mean = []
    tiles = []
    index = 0
    tile_w = int(contact_cfg["tile_width"])
    tile_h = int(contact_cfg["tile_height"])

    while True:
        ok, frame = capture.read()
        if not ok:
            break
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        mean = float(gray.mean())
        std = float(gray.std())
        luma_mean.append(mean)
        luma_std.append(std)
        dark = float((gray <= frames_cfg["black_mean"]).mean())
        bright = float((gray >= frames_cfg["white_mean"]).mean())
        if mean <= frames_cfg["black_mean"] or dark >= frames_cfg["black_white_fraction"]:
            black.append(index)
        if mean >= frames_cfg["white_mean"] or bright >= frames_cfg["black_white_fraction"]:
            white.append(index)

        small_h = max(36, int(round(frame.shape[0] * flow_width / frame.shape[1])))
        small = cv2.resize(frame, (flow_width, small_h), interpolation=cv2.INTER_AREA)
        small_gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        median = np.median(small.reshape(-1, 3), axis=0)
        dist = np.linalg.norm(small.astype(np.float32) - median.astype(np.float32), axis=2)
        mono_frac.append(float((dist < float(start_cfg["mono_color_distance"])).mean()))

        if prev_full is not None:
            delta = float(np.mean(np.abs(frame.astype(np.int16) - prev_full.astype(np.int16))))
            if delta <= float(frames_cfg["duplicate_mean_abs"]):
                duplicates.append(index)
            flow = cv2.calcOpticalFlowFarneback(
                prev_small, small_gray, None, 0.5, 3, 15, 3, 5, 1.2, 0
            )
            mag = np.sqrt(flow[..., 0] ** 2 + flow[..., 1] ** 2)
            flow_mags.append(float(np.median(mag)))
        prev_full = frame
        prev_small = small_gray
        tiles.append(cv2.resize(frame, (tile_w, tile_h), interpolation=cv2.INTER_AREA))
        index += 1

    capture.release()
    decoded = index
    picks = even_indices(decoded, int(contact_cfg["count"]))
    contact_frames = [(i, tiles[i]) for i in picks if i < len(tiles)]
    tiles.clear()

    flow_for_corr = flow_mags[1:] if len(flow_mags) > 1 else []
    steps = command_steps[: len(flow_for_corr)]
    return {
        "decoded_frames": decoded,
        "reported_frames": reported,
        "duplicate_frames": duplicates,
        "black_frames": black,
        "white_frames": white,
        "flow_median": flow_mags,
        "flow_for_corr": flow_for_corr,
        "command_steps": steps,
        "luma_mean": luma_mean,
        "luma_std": luma_std,
        "mono_fraction": mono_frac,
        "contact_frames": contact_frames,
        "contact_indices": picks,
    }


def start_occlusion(video: dict, rows: list[dict], info: dict, thresholds: dict) -> dict:
    from .metrics import first_move_frame, latency_pictures

    cfg = thresholds["start"]
    window = min(int(cfg["window_frames"]), len(video["luma_std"]))
    if window <= 0:
        return {
            "occluded": False,
            "reason": "沒有畫面可看起點",
            "window_frames": 0,
            "mono_fraction": None,
            "luma_std": None,
            "stuck_run": 0,
            "first_clear_frame": None,
            "occluded_frames": 0,
        }

    mono = float(np.median(video["mono_fraction"][:window]))
    std = float(np.median(video["luma_std"][:window]))
    flat = mono >= float(cfg["mono_fraction"]) and std <= float(cfg["luma_std_max"])

    move_at = first_move_frame(rows)
    latency = latency_pictures(info)
    begin = min(len(video["flow_median"]) - 1, move_at + max(latency, 0))
    steps = [0.0] + list(video["command_steps"])
    stuck_flags = []
    for i in range(len(video["flow_median"])):
        moving = i < len(steps) and steps[i] >= float(cfg["moving_step_m"])
        stuck = video["flow_median"][i] < float(cfg["stuck_flow"])
        stuck_flags.append(i >= begin and moving and stuck)
    run = 0
    best = 0
    first_clear = None
    for i, flag in enumerate(stuck_flags):
        if flag:
            run += 1
            best = max(best, run)
        else:
            if run and first_clear is None and i >= begin:
                first_clear = i
            run = 0
    stuck = best >= int(cfg["stuck_frames"])

    opening = 0
    for i in range(len(video["luma_std"])):
        look_wall = (
            video["mono_fraction"][i] >= float(cfg["mono_fraction"]) * 0.9
            and video["luma_std"][i] <= float(cfg["luma_std_max"]) + 4
        )
        if look_wall:
            opening += 1
        else:
            break
    if stuck and first_clear is not None:
        opening = max(opening, first_clear)
    elif stuck:
        opening = max(opening, begin + best)

    occluded = bool(flat or stuck)
    reasons = []
    if flat:
        reasons.append(
            "前段大片單色（中位單色比例 %.2f，亮度標準差 %.1f）" % (mono, std)
        )
    if stuck:
        reasons.append("鏡頭開始移動後畫面幾乎不動（連續 %d 張）" % best)
    if occluded and opening:
        reasons.append("約前 %d 張仍像卡在起點" % opening)

    return {
        "occluded": occluded,
        "reason": "；".join(reasons) if reasons else "起點畫面有內容且有移動",
        "window_frames": window,
        "mono_fraction": mono,
        "luma_std": std,
        "flat_start": flat,
        "stuck_after_move": stuck,
        "stuck_run": best,
        "first_clear_frame": first_clear,
        "occluded_frames": opening if occluded else 0,
        "move_starts_at": move_at,
        "latency_pictures": latency,
    }


def write_contact_sheet(path: Path, frames: list[tuple[int, np.ndarray]], thresholds: dict) -> int:
    cfg = thresholds["contact"]
    tile_w = int(cfg["tile_width"])
    tile_h = int(cfg["tile_height"])
    label_h = 22
    count = len(frames)
    cols = 4 if count >= 12 else max(1, count)
    rows = int(np.ceil(count / cols)) if count else 1
    sheet = np.full((rows * (tile_h + label_h), cols * tile_w, 3), 18, dtype=np.uint8)
    for n, (index, frame) in enumerate(frames):
        r, c = divmod(n, cols)
        tile = frame if frame.shape[1] == tile_w and frame.shape[0] == tile_h else cv2.resize(
            frame, (tile_w, tile_h), interpolation=cv2.INTER_AREA
        )
        y0 = r * (tile_h + label_h)
        x0 = c * tile_w
        sheet[y0 : y0 + tile_h, x0 : x0 + tile_w] = tile
        cv2.putText(
            sheet,
            "f%d" % index,
            (x0 + 6, y0 + tile_h + 16),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.5,
            (230, 230, 230),
            1,
            cv2.LINE_AA,
        )
    quality = 85
    max_bytes = int(cfg["max_bytes"])
    encoded = None
    while quality >= 40:
        ok, buf = cv2.imencode(".jpg", sheet, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
        if not ok:
            raise RuntimeError("縮圖總覽編碼失敗")
        encoded = buf
        if buf.nbytes <= max_bytes:
            break
        quality -= 10
    if encoded is None:
        raise RuntimeError("縮圖總覽編碼失敗")
    path.write_bytes(encoded.tobytes())
    return int(encoded.nbytes)
