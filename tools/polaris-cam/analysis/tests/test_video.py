# Unit tests for picture metrics, occlusion, contact sheet and a tiny take.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from cam_analysis.config import load_thresholds
from cam_analysis.pipeline import analyze_take
from cam_analysis.video import inspect_video, start_occlusion, write_contact_sheet
from cam_analysis.watch import iter_takes, needs_analysis


def _write_video(path: Path, frames: list[np.ndarray], fps: int = 10) -> None:
    height, width = frames[0].shape[:2]
    if path.suffix.lower() == ".avi":
        writer = cv2.VideoWriter(str(path), 0, fps, (width, height))
    else:
        writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"mp4v"), fps, (width, height))
    if not writer.isOpened():
        raise unittest.SkipTest("此環境寫不出測試影片")
    for frame in frames:
        writer.write(frame)
    writer.release()


def _solid(color, size=(160, 90)):
    frame = np.zeros((size[1], size[0], 3), dtype=np.uint8)
    frame[:] = color
    return frame


def _noisy_wall(seed: int, size=(160, 90)):
    rng = np.random.default_rng(seed)
    base = np.full((size[1], size[0], 3), (90, 100, 95), dtype=np.uint8)
    noise = rng.integers(0, 6, base.shape, dtype=np.uint8)
    return cv2.add(base, noise)


def _cabin(shift: int, size=(160, 90)):
    frame = np.zeros((size[1], size[0], 3), dtype=np.uint8)
    frame[:] = (40, 40, 40)
    cv2.rectangle(frame, (10 + shift, 10), (50 + shift, 70), (200, 180, 40), -1)
    cv2.circle(frame, (120, 40), 18, (30, 30, 200), -1)
    return frame


def _scene(shift: int, size=(160, 90)):
    """Full-frame texture so median optical flow follows the camera step."""
    rng = np.random.default_rng(7)
    noise = rng.integers(30, 220, (size[1], size[0], 3), dtype=np.uint8)
    return np.roll(noise, shift, axis=1)


def _rows_for_motion(count: int, lead: int = 3, step: float = 0.08):
    rows = []
    for i in range(count):
        phase = "lead" if i < lead else "move"
        y = 0.0 if i < lead else step * (i - lead + 1)
        rows.append({"phase": phase, "x_m": "0", "y_m": str(y), "z_m": "0",
                     "heading_deg": "0", "pitch_deg": "0", "bank_deg": "0"})
    steps = [abs(float(rows[i]["y_m"]) - float(rows[i - 1]["y_m"])) for i in range(1, count)]
    return rows, steps


class VideoMetricsTest(unittest.TestCase):
    def setUp(self):
        self.th = load_thresholds(ROOT / "thresholds.ini")

    def test_duplicates_and_black(self):
        frames = [_solid((0, 0, 0))] * 3 + [_cabin(0), _cabin(0)]
        with tempfile.TemporaryDirectory() as tmp:
            avi = Path(tmp) / "t.avi"
            _write_video(avi, frames)
            video = inspect_video(avi, self.th, [0, 0, 0.1, 0.1], expected_frames=5)
            self.assertEqual(video["decoded_frames"], 5)
            self.assertGreaterEqual(len(video["black_frames"]), 3)
            self.assertGreaterEqual(len(video["duplicate_frames"]), 1)

    def test_start_occlusion_on_wall_then_cabin(self):
        frames = [_noisy_wall(i) for i in range(12)] + [_cabin(i) for i in range(12)]
        rows, steps = _rows_for_motion(24, lead=4, step=0.05)
        with tempfile.TemporaryDirectory() as tmp:
            mp4 = Path(tmp) / "t.mp4"
            _write_video(mp4, frames)
            video = inspect_video(mp4, self.th, steps, expected_frames=24)
            occ = start_occlusion(video, rows, {"response": {"latency_pictures": [1, 1]}}, self.th)
            self.assertTrue(occ["occluded"], occ)

    def test_contact_sheet_under_limit(self):
        frames = [(i, _cabin(i)) for i in range(16)]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "sheet.jpg"
            size = write_contact_sheet(path, frames, self.th)
            self.assertTrue(path.is_file())
            self.assertLessEqual(size, 2_000_000)
            self.assertGreater(size, 1000)

    def test_moving_cabin_not_occluded(self):
        frames = [_scene(i * 3) for i in range(20)]
        rows, steps = _rows_for_motion(20, lead=3, step=0.08)
        with tempfile.TemporaryDirectory() as tmp:
            mp4 = Path(tmp) / "t.mp4"
            _write_video(mp4, frames)
            video = inspect_video(mp4, self.th, steps, expected_frames=20)
            occ = start_occlusion(video, rows, {"response": {"latency_pictures": [1, 1]}}, self.th)
            self.assertFalse(occ["flat_start"], occ)
            self.assertFalse(occ["occluded"], occ)

    def test_mid_freeze_is_not_start_occlusion(self):
        frames = [_scene(i * 4) for i in range(8)]
        frozen = frames[-1].copy()
        frames.extend([frozen.copy() for _ in range(12)])
        frames.extend([_scene(40 + i * 4) for i in range(8)])
        rows, steps = _rows_for_motion(28, lead=2, step=0.08)
        with tempfile.TemporaryDirectory() as tmp:
            avi = Path(tmp) / "t.avi"
            _write_video(avi, frames)
            video = inspect_video(avi, self.th, steps, expected_frames=28)
            occ = start_occlusion(video, rows, {"response": {"latency_pictures": [1, 1]}}, self.th)
            self.assertFalse(occ["occluded"], occ)
            self.assertNotIn("前 28", occ.get("reason") or "")
            self.assertGreaterEqual(occ.get("later_stuck_run") or 0, 8)


class PipelineTest(unittest.TestCase):
    def test_analyze_synthetic_take(self):
        frames = [_cabin(i * 2) for i in range(16)]
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            stem = folder / "take-20260101-000000"
            _write_video(stem.with_suffix(".mp4"), frames)
            header = (
                "frame,phase,x_m,y_m,z_m,heading_deg,pitch_deg,bank_deg,fov_rad,"
                "right_m,up_m,forward_m,mount_pitch_deg,mount_yaw_deg,mount_roll_deg,"
                "step,waited_pictures,sim_frames,still,confirmed,retries,set_us,picture_us,"
                "rb_x_m,rb_y_m,rb_z_m,rb_heading_deg,rb_pitch_deg,rb_bank_deg,rb_fov_rad\n"
            )
            lines = [header]
            for i in range(16):
                phase = "lead" if i < 3 else ("tail" if i > 12 else "move")
                y = 0.0 if i < 3 else (0.1 * (i - 2) if i <= 12 else 1.0)
                lines.append(
                    "%d,%s,0,%.4f,0,1,-8,0,1,0,0,0,0,0,0,0,0,0,0,1,0,0,0,0,%.4f,0,1,-8,0,1\n"
                    % (i, phase, y, y)
                )
            stem.with_suffix(".csv").write_text("".join(lines), encoding="utf-8")
            info = {
                "format": "polaris-cam-motion",
                "frames": 16,
                "fps": 10,
                "mp4": stem.with_suffix(".mp4").name,
                "csv": stem.with_suffix(".csv").name,
                "response": {"latency_pictures": [2, 2], "latency_ms": 50},
                "recorded": {"encoder_failures": 0},
                "frame_generation": {"on": False, "setting": "NONE"},
                "readback": {"position_residual_m": 0.0},
                "polaris_cam": "test",
            }
            stem.with_suffix(".json").write_text(json.dumps(info), encoding="utf-8")
            out = folder / "out"
            result = analyze_take(stem.with_suffix(".json"), out_dir=out)
            self.assertIn(result["verdict"], {"PASS", "WARN", "FAIL"})
            self.assertTrue((out / "take-20260101-000000.report.json").is_file())
            md = (out / "take-20260101-000000.report.md").read_text(encoding="utf-8")
            last = [line for line in md.splitlines() if line.strip()][-1]
            self.assertTrue(last.startswith(("PASS", "WARN", "FAIL")))
            contact = out / "take-20260101-000000.contact.jpg"
            self.assertTrue(contact.is_file())
            self.assertLessEqual(contact.stat().st_size, 2_000_000)
            self.assertEqual(result["metrics"]["frame_count"]["csv"], 16)
            pictures = [item["picture"] for item in result["metrics"]["contact_frames"]]
            self.assertEqual(pictures[0], 1)
            self.assertEqual(pictures[-1], 16)

    def test_watch_helpers(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            json_path = folder / "take-20260101-000001.json"
            json_path.write_text("{}", encoding="utf-8")
            (folder / "take-20260101-000001.report.json").write_text("{}", encoding="utf-8")
            self.assertEqual(iter_takes(folder), [json_path])
            csv_path = json_path.with_suffix(".csv")
            mp4_path = json_path.with_suffix(".mp4")
            csv_path.write_text("frame\n", encoding="utf-8")
            mp4_path.write_bytes(b"x")
            report = folder / "take-20260101-000001.report.json"
            import os
            import time
            now = time.time()
            os.utime(report, (now + 10, now + 10))
            self.assertFalse(needs_analysis(json_path))
            os.utime(json_path, (now + 20, now + 20))
            self.assertTrue(needs_analysis(json_path))


if __name__ == "__main__":
    unittest.main()
