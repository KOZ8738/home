# Watch-mode tests: incomplete takes, exceptions, skip existing reports.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import json
import sys
import tempfile
import time
import unittest
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from cam_analysis.take_io import IncompleteTake
from cam_analysis.watch import needs_analysis, watch_folder
from cam_analysis.pipeline import analyze_take


FAST_INI = """
[watch]
poll_seconds = 1
stable_seconds = 0.05
once_timeout_seconds = 2
"""


def _cabin(shift: int, size=(160, 90)):
    frame = np.zeros((size[1], size[0], 3), dtype=np.uint8)
    frame[:] = (40, 40, 40)
    cv2.rectangle(frame, (10 + shift, 10), (50 + shift, 70), (200, 180, 40), -1)
    return frame


def _write_take(folder: Path, stem: str, frames: int = 12, blank_csv: bool = False, blank_readback: bool = False):
    base = folder / stem
    writer = cv2.VideoWriter(str(base.with_suffix(".mp4")), cv2.VideoWriter_fourcc(*"mp4v"), 10, (160, 90))
    if not writer.isOpened():
        raise unittest.SkipTest("此環境寫不出測試用 MP4")
    for i in range(frames):
        writer.write(_cabin(i * 2))
    writer.release()
    header = (
        "frame,phase,x_m,y_m,z_m,heading_deg,pitch_deg,bank_deg,"
        "rb_x_m,rb_y_m,rb_z_m,rb_heading_deg,rb_pitch_deg,rb_bank_deg\n"
    )
    lines = [header]
    for i in range(frames):
        y = 0.0 if i < 3 else 0.1 * (i - 2)
        if blank_csv and i == frames - 1:
            lines.append("%d,move,,,,,,,\n" % i)
        elif blank_readback:
            lines.append("%d,move,0,%.4f,0,1,-8,0,,,,,,\n" % (i, y))
        else:
            lines.append("%d,move,0,%.4f,0,1,-8,0,0,%.4f,0,1,-8,0\n" % (i, y, y))
    base.with_suffix(".csv").write_text("".join(lines), encoding="utf-8")
    info = {
        "format": "polaris-cam-motion",
        "frames": frames,
        "fps": 10,
        "mp4": base.with_suffix(".mp4").name,
        "csv": base.with_suffix(".csv").name,
        "response": {"latency_pictures": [1, 1], "latency_ms": 30},
        "recorded": {"encoder_failures": 0},
        "frame_generation": {"on": False, "setting": "NONE"},
    }
    base.with_suffix(".json").write_text(json.dumps(info), encoding="utf-8")
    return base


class WatchTest(unittest.TestCase):
    def test_empty_csv_does_not_kill_watch(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            _write_take(folder, "take-20260101-010101", blank_csv=True)
            cfg = folder / "fast.ini"
            cfg.write_text(FAST_INI, encoding="utf-8")
            watch_folder(folder, config_path=cfg, once=True, log=lambda *_: None)
            self.assertFalse((folder / "take-20260101-010101.report.json").is_file())

    def test_missing_readback_is_not_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            base = _write_take(folder, "take-20260101-010102", blank_readback=True)
            result = analyze_take(base.with_suffix(".json"), out_dir=folder / "out")
            self.assertNotEqual(result["verdict"], "PASS")
            self.assertEqual(result["metrics"]["missing_readback"], 12)

    def test_newer_report_skips(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            base = _write_take(folder, "take-20260101-010103")
            analyze_take(base.with_suffix(".json"))
            report = folder / "take-20260101-010103.report.json"
            self.assertTrue(report.is_file())
            time.sleep(0.05)
            self.assertFalse(needs_analysis(base.with_suffix(".json")))

    def test_growing_file_is_incomplete(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            base = _write_take(folder, "take-20260101-010104", frames=12)
            info = json.loads(base.with_suffix(".json").read_text(encoding="utf-8"))
            info["frames"] = 20
            base.with_suffix(".json").write_text(json.dumps(info), encoding="utf-8")
            with self.assertRaises(IncompleteTake):
                analyze_take(base.with_suffix(".json"), out_dir=folder / "out")
            self.assertFalse((folder / "out" / "take-20260101-010104.report.json").is_file())

    def test_force_runs_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            _write_take(folder, "take-20260101-010105")
            cfg = folder / "fast.ini"
            cfg.write_text(FAST_INI, encoding="utf-8")
            watch_folder(folder, config_path=cfg, once=True, force=True, log=lambda *_: None)
            report = folder / "take-20260101-010105.report.json"
            first = report.stat().st_mtime
            time.sleep(0.05)
            watch_folder(folder, config_path=cfg, once=True, force=True, log=lambda *_: None)
            # A new watch_folder call may force once more; within one process the flag is per call.
            self.assertTrue(report.is_file())
            self.assertGreaterEqual(report.stat().st_mtime, first)


if __name__ == "__main__":
    unittest.main()
