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


def inspect_video(path: Path, thresholds: dict, command_steps: list[float], expected_frames: int | None = None) -> dict:
    """Decode the take: duplicates, black/white, flow, start look. Keep only contact tiles."""
    frames_cfg = thresholds["frames"]
    flow_cfg = thresholds["flow"]
    start_cfg = thresholds["start"]
    contact_cfg = thresholds["contact"]

    capture = _open(path)
    reported = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    guess = expected_frames or reported or 0
    picks_guess = set(even_indices(guess, int(contact_cfg["count"]))) if guess else set()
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
    tiles = {}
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
        if index in picks_guess:
            tiles[index] = cv2.resize(frame, (tile_w, tile_h), interpolation=cv2.INTER_AREA)
        index += 1

    capture.release()
    decoded = index
    picks = even_indices(decoded, int(contact_cfg["count"]))
    missing = [i for i in picks if i not in tiles]
    if missing:
        tiles.update(_read_tiles(path, missing, tile_w, tile_h))
    contact_frames = [(i, tiles[i]) for i in picks if i in tiles]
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


def _read_tiles(path: Path, indices: list[int], tile_w: int, tile_h: int) -> dict:
    want = set(indices)
    found = {}
    capture = _open(path)
    index = 0
    while want:
        ok, frame = capture.read()
        if not ok:
            break
        if index in want:
            found[index] = cv2.resize(frame, (tile_w, tile_h), interpolation=cv2.INTER_AREA)
            want.remove(index)
        index += 1
    capture.release()
    return found


def _break_out(flow: list[float], steps: list[float], start: int, end: int, moving_step: float, window: int) -> float | None:
    """How many times more the picture moves per commanded step just after a
    start run [start, end) than during it (median flow / step over the run,
    against the same over up to ``window`` moving pictures from ``end``), when
    the run ended with the camera still moving: the picture woke up mid-move.
    None when the run lasted to the take's end, or ended because the move did
    (or paused): then the picture never broke out of anything."""
    n = min(len(flow), len(steps))
    if end >= n or steps[end] < moving_step:
        return None
    during = [flow[i] / max(steps[i], 1e-9) for i in range(start, end)]
    after = [flow[i] / max(steps[i], 1e-9) for i in range(end, min(n, end + max(window, 1))) if steps[i] >= moving_step]
    if not during or not after:
        return None
    return float(np.median(after)) / max(float(np.median(during)), 1e-9)


def start_occlusion(video: dict, rows: list[dict], info: dict, thresholds: dict) -> dict:
    """Whether the take's first pictures are blocked (the camera starts in a
    wall or the fuselage). The CSV says where the camera went; the picture
    backs it up. Two picture signs:

    - a flat opening (a large single-colour, low-contrast picture): the
      occluder itself is in view. Counted as it is.
    - a stuck start (the commanded camera moves, the median optical flow
      stays below ``stuck_flow``): the picture does not follow. When the CSV
      readback proves the camera did go along the commanded path over that
      run (metrics.readback_follows), a slow picture is only a low-texture
      scene (night sky, sea, haze), and it counts as an occluded start only
      if the picture then breaks out mid-move: flow per commanded step
      jumping ``break_out_gain_ratio`` times or more as the camera leaves a
      wall. Without such a readback (none, stuck, or off the command) the
      stuck start counts, as before.

    A fixed take (定點錄影, path=fixed) never moves: there is no stuck start
    to see, and a flat picture may be the whole take (sky, a hangar wall
    the shot is meant to hold). It is said as the fixed view's (``fixed``:
    True), for the verdict to grade as a warning to look at the contact
    sheet, never as a start that failed to clear.
    """
    from .metrics import first_move_frame, is_fixed, latency_pictures, readback_follows

    cfg = thresholds["start"]
    fixed = is_fixed(info)
    window = min(int(cfg["window_frames"]), len(video["luma_std"]))
    empty = {
        "occluded": False,
        "fixed": fixed,
        "reason": "沒有畫面可看起點",
        "window_frames": 0,
        "mono_fraction": None,
        "luma_std": None,
        "stuck_run": 0,
        "later_stuck_run": 0,
        "first_clear_csv_frame": None,
        "first_clear_picture": None,
        "occluded_frames": 0,
        "readback_follows": None,
        "readback_check": None,
        "break_out": False,
        "break_out_gain_ratio": None,
        "low_texture": False,
    }
    if window <= 0:
        return empty

    mono = float(np.median(video["mono_fraction"][:window]))
    std = float(np.median(video["luma_std"][:window]))
    flat = mono >= float(cfg["mono_fraction"]) and std <= float(cfg["luma_std_max"])

    move_at = first_move_frame(rows)
    latency = latency_pictures(info)
    n = len(video["flow_median"])
    begin = min(max(n - 1, 0), move_at + max(latency, 0))
    steps = [0.0] + list(video["command_steps"])
    moving_at = None
    for i in range(begin, n):
        if i < len(steps) and steps[i] >= float(cfg["moving_step_m"]):
            moving_at = i
            break

    stuck_flags = []
    for i in range(n):
        moving = i < len(steps) and steps[i] >= float(cfg["moving_step_m"])
        stuck = video["flow_median"][i] < float(cfg["stuck_flow"])
        stuck_flags.append(moving and stuck)

    grace = int(cfg.get("start_stuck_grace_frames", 6))
    start_run = 0
    first_clear = None
    stuck_start = False
    later_best = 0
    run_from = None
    if moving_at is not None:
        for i in range(moving_at, min(n, moving_at + grace + 1)):
            if stuck_flags[i]:
                run_from = i
                break
            if i < len(steps) and steps[i] >= float(cfg["moving_step_m"]) and not stuck_flags[i]:
                # Commanded motion already shows in the picture: start is not stuck.
                break
        if run_from is not None:
            i = run_from
            while i < n and stuck_flags[i]:
                start_run += 1
                i += 1
            if i < n:
                first_clear = i
            stuck_start = start_run >= int(cfg["stuck_frames"])
        run = 0
        scan_from = (first_clear if first_clear is not None else (moving_at + start_run))
        for i in range(scan_from, n):
            if stuck_flags[i]:
                run += 1
                later_best = max(later_best, run)
            else:
                run = 0

    # The stuck start against the CSV: a readback that went along the
    # command explains a slow picture, unless the picture broke out mid-move.
    check = None
    gain_ratio = None
    broke_out = False
    low_texture = False
    if stuck_start and run_from is not None:
        pose_cfg = thresholds.get("pose") or {}
        check = readback_follows(
            rows,
            run_from,
            run_from + start_run,
            position_m=float(pose_cfg.get("position_warn_m", 0.02)),
            angle_deg=float(pose_cfg.get("angle_warn_deg", 0.25)),
            angle_metres_per_deg=float((thresholds.get("flow") or {}).get("angle_metres_per_deg", 0.05)),
            path_fraction=float(cfg.get("readback_path_fraction", 0.5)),
        )
        gain_ratio = _break_out(
            video["flow_median"],
            steps,
            run_from,
            run_from + start_run,
            float(cfg["moving_step_m"]),
            int(cfg["stuck_frames"]),
        )
        broke_out = gain_ratio is not None and gain_ratio >= float(cfg.get("break_out_gain_ratio", 5.0))
        low_texture = bool(check["follows"]) and not broke_out
    stuck_counts = stuck_start and not low_texture and not fixed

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
    if stuck_counts and first_clear is not None:
        opening = max(opening, first_clear)
    elif stuck_counts:
        opening = max(opening, (moving_at or 0) + start_run)

    occluded = bool(flat or stuck_counts)
    reasons = []
    if flat and fixed:
        reasons.append(
            "定點畫面大片單色（中位單色比例 %.2f，亮度標準差 %.1f）；定點錄影的鏡頭本來就不動，"
            "請看縮圖確認不是卡在機身或牆裡" % (mono, std)
        )
    elif flat:
        reasons.append(
            "前段大片單色（中位單色比例 %.2f，亮度標準差 %.1f）" % (mono, std)
        )
    if stuck_counts:
        if broke_out:
            reasons.append(
                "鏡頭開始移動後畫面幾乎不動（連續 %d 張），之後在移動中突然脫出（每單位指令的光流變為 %.0f 倍）"
                % (start_run, gain_ratio)
            )
        else:
            reasons.append("鏡頭開始移動後畫面幾乎不動（連續 %d 張）" % start_run)
    if occluded and opening and not fixed:
        reasons.append("約前 %d 張仍像卡在起點" % opening)
    if low_texture:
        reasons.append(
            "鏡頭開始移動後光流偏低（連續 %d 張），但 CSV 讀回證實鏡頭照指令移動、畫面也沒有在移動中突然脫出，"
            "視為低紋理畫面（夜空、海面等），不算遮擋" % start_run
        )

    first_clear_picture = None if first_clear is None else first_clear + 1
    return {
        "occluded": occluded,
        "fixed": fixed,
        "reason": "；".join(reasons) if reasons else ("定點畫面有內容" if fixed else "起點畫面有內容且有移動"),
        "window_frames": window,
        "mono_fraction": mono,
        "luma_std": std,
        "flat_start": flat,
        "stuck_after_move": stuck_start,
        "stuck_run": start_run,
        "later_stuck_run": later_best,
        "first_clear_csv_frame": first_clear,
        "first_clear_picture": first_clear_picture,
        "occluded_frames": opening if occluded else 0,
        "move_starts_at": move_at,
        "latency_pictures": latency,
        "readback_follows": None if check is None else bool(check["follows"]),
        "readback_check": check,
        "break_out": broke_out,
        "break_out_gain_ratio": gain_ratio,
        "low_texture": low_texture,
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
            str(index + 1),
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
    if encoded.nbytes > max_bytes:
        raise RuntimeError("縮圖總覽仍大於 %d 位元組" % max_bytes)
    path.write_bytes(encoded.tobytes())
    return int(encoded.nbytes)
