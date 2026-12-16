# Unit tests for pose metrics, correlation, verdict and reports.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from cam_analysis.config import load_thresholds
from cam_analysis.metrics import (
    angle_diff_deg,
    command_steps,
    even_indices,
    pearson,
    pose_errors,
    wrap_deg,
)
from cam_analysis.report import write_markdown
from cam_analysis.verdict import judge


def _row(**kwargs):
    base = {
        "x_m": "0",
        "y_m": "0",
        "z_m": "0",
        "heading_deg": "0",
        "pitch_deg": "0",
        "bank_deg": "0",
        "rb_x_m": "0",
        "rb_y_m": "0",
        "rb_z_m": "0",
        "rb_heading_deg": "0",
        "rb_pitch_deg": "0",
        "rb_bank_deg": "0",
        "phase": "lead",
    }
    base.update({k: str(v) for k, v in kwargs.items()})
    return base


class MetricsTest(unittest.TestCase):
    def test_wrap_and_heading(self):
        self.assertAlmostEqual(wrap_deg(190), -170)
        self.assertAlmostEqual(angle_diff_deg(179, -179), 2)

    def test_pose_errors(self):
        rows = [
            _row(x_m=1, rb_x_m=1.003, pitch_deg=-9, rb_pitch_deg=-9.1, heading_deg=10, rb_heading_deg=10.05),
            _row(x_m=2, rb_x_m=2.0, pitch_deg=-9, rb_pitch_deg=-9.0, heading_deg=10, rb_heading_deg=10.0),
        ]
        err = pose_errors(rows)
        self.assertAlmostEqual(err["position_m"]["max"], 0.003, places=6)
        self.assertAlmostEqual(err["pitch_deg"]["max"], 0.1, places=6)
        self.assertAlmostEqual(err["heading_deg"]["max"], 0.05, places=6)

    def test_pearson_tracks_command(self):
        xs = [0, 1, 2, 3, 4, 5]
        ys = [0.0, 2.1, 3.9, 6.2, 8.0, 9.7]
        corr = pearson(xs, ys)
        self.assertIsNotNone(corr)
        self.assertGreater(corr, 0.99)
        self.assertIsNone(pearson([1, 1, 1], [2, 3, 4]))

    def test_command_steps_move(self):
        rows = [_row(y_m=0, phase="lead"), _row(y_m=0, phase="lead"), _row(y_m=1.5, phase="move")]
        steps = command_steps(rows)
        self.assertEqual(len(steps), 2)
        self.assertLess(steps[0], 1e-9)
        self.assertAlmostEqual(steps[1], 1.5)

    def test_even_indices_include_ends(self):
        picks = even_indices(210, 16)
        self.assertEqual(len(picks), 16)
        self.assertEqual(picks[0], 0)
        self.assertEqual(picks[-1], 209)


class VerdictTest(unittest.TestCase):
    def setUp(self):
        self.th = load_thresholds(ROOT / "thresholds.ini")

    def _ok(self, **overrides):
        metrics = {
            "frame_count": {"json": 10, "csv": 10, "mp4": 10},
            "pitch_agree_deg": {"max": 0.01},
            "heading_agree_deg": {"max": 0.01},
            "bank_agree_deg": {"max": 0.01},
            "missing_readback": 0,
            "missing_readback_fraction": 0.0,
            "readback_rows": 10,
            "position_error_m": {"max": 0.001, "count": 10},
            "latency_pictures": 3,
            "encoder_failures": 0,
            "frame_generation": {"on": False, "setting": "NONE"},
            "duplicate_frame_count": 0,
            "black_frame_count": 0,
            "white_frame_count": 0,
            "flow_command_correlation": 0.92,
            "start_occlusion": {"occluded": False, "reason": "ok", "occluded_frames": 0},
        }
        metrics.update(overrides)
        return metrics

    def test_pass(self):
        result = judge(self._ok(), self.th)
        self.assertEqual(result["verdict"], "PASS")
        self.assertTrue(result["summary"].startswith("PASS"))

    def test_start_occlusion_warns(self):
        result = judge(
            self._ok(start_occlusion={"occluded": True, "reason": "牆", "occluded_frames": 2}),
            self.th,
        )
        self.assertEqual(result["verdict"], "WARN")
        self.assertTrue(any("起點被遮擋" in r for r in result["reasons"]))
        self.assertTrue(result["summary"].startswith("WARN：起點被遮擋"))
        self.assertFalse(result["summary"].startswith("WARN：WARN"))

    def test_occlusion_half_take_fails(self):
        result = judge(
            self._ok(start_occlusion={"occluded": True, "reason": "牆", "occluded_frames": 6}),
            self.th,
        )
        self.assertEqual(result["verdict"], "FAIL")

    def test_mismatch_and_encoder_fail(self):
        result = judge(self._ok(frame_count={"json": 10, "csv": 9, "mp4": 10}, encoder_failures=2), self.th)
        self.assertEqual(result["verdict"], "FAIL")

    def test_low_correlation_fails(self):
        result = judge(self._ok(flow_command_correlation=0.2), self.th)
        self.assertEqual(result["verdict"], "FAIL")

    def test_missing_readback_cannot_pass(self):
        result = judge(
            self._ok(
                missing_readback=10,
                missing_readback_fraction=1.0,
                position_error_m={"max": None, "count": 0},
            ),
            self.th,
        )
        self.assertEqual(result["verdict"], "FAIL")

    def test_markdown_ends_with_verdict(self):
        payload = {
            "take": "take-demo",
            "metrics": self._ok(),
            "summary": "PASS：各項都在門檻內",
            "contact": "take-demo.contact.jpg",
        }
        path = ROOT / "tests" / "_tmp_report.md"
        try:
            write_markdown(path, payload)
            lines = [line for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
            self.assertTrue(lines[-1].startswith("PASS"))
        finally:
            if path.exists():
                path.unlink()


class ConfigTest(unittest.TestCase):
    def test_defaults_and_file(self):
        th = load_thresholds(ROOT / "thresholds.ini")
        self.assertEqual(th["contact"]["count"], 16)
        self.assertLessEqual(th["contact"]["max_bytes"], 2000000)
        self.assertEqual(th["start"]["start_occluded_level"], "warn")
        self.assertAlmostEqual(th["flow"]["corr_warn"], 0.75)


if __name__ == "__main__":
    unittest.main()
