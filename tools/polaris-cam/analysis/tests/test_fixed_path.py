# Unit tests for 定點錄影 (path=fixed, Viewer 0.3.15): the batch job, the
# verdict, the start-occlusion check and the summary table's words.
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

from cam_analysis.batch import BatchError, merge_motion, validate_motion
from cam_analysis.config import load_thresholds
from cam_analysis.metrics import is_fixed, path_kind
from cam_analysis.pipeline import analyze_take
from cam_analysis.smoke import path_mode, reproduction_from_take
from cam_analysis.verdict import judge
from cam_analysis.video import inspect_video, start_occlusion

START = "1.25,2.5,-18,-3,-15,0,0.85"
END = "-2,2.5,10,0,90,0,0.85"
KEY = "0,2,-5,-5,10,0,0.8"


def _write_video(path: Path, frames: list[np.ndarray], fps: int = 10) -> None:
    height, width = frames[0].shape[:2]
    fourcc = 0 if path.suffix.lower() == ".avi" else cv2.VideoWriter_fourcc(*"mp4v")
    writer = cv2.VideoWriter(str(path), fourcc, fps, (width, height))
    if not writer.isOpened():
        raise unittest.SkipTest("此環境寫不出測試影片")
    for frame in frames:
        writer.write(frame)
    writer.release()


def _scene(size=(160, 90)):
    rng = np.random.default_rng(11)
    return rng.integers(30, 220, (size[1], size[0], 3), dtype=np.uint8)


def _wall(size=(160, 90)):
    frame = np.zeros((size[1], size[0], 3), dtype=np.uint8)
    frame[:] = (90, 100, 95)
    return frame


def _held_rows(count: int) -> list[dict]:
    """A fixed take's CSV: every picture the start, phase move."""
    return [
        {"phase": "move", "x_m": "1.25", "y_m": "2.5", "z_m": "-18", "heading_deg": "-15", "pitch_deg": "-3", "bank_deg": "0"}
        for _ in range(count)
    ]


def _fixed_info(frames: int, fps: int = 10, kind: str = "fixed") -> dict:
    path = {"lead": 0, "steps": frames, "tail": 0, "ease": "in-out", "kind": kind}
    if kind == "fixed":
        path["fixed"] = {"from": "start", "seconds": frames / fps, "pictures": frames, "pace": "real-time"}
    return {
        "format": "polaris-cam-motion",
        "frames": frames,
        "fps": fps,
        "response": {"latency_pictures": [2, 2], "latency_ms": 50},
        "recorded": {"encoder_failures": 0},
        "frame_generation": {"on": False, "setting": "NONE"},
        "readback": {"position_residual_m": 0.0},
        "polaris_cam": "test",
        "path": path,
    }


class FixedBatchJobTest(unittest.TestCase):
    def test_fixed_needs_only_the_start(self):
        motion = validate_motion({"path": "fixed", "start": START, "seconds": "10", "fps": "30"})
        self.assertEqual(motion["path"], "fixed")
        # The start may come from polaris-cam.ini (the Viewer lays the job over it).
        self.assertEqual(validate_motion({"path": "fixed"}), {"path": "fixed"})

    def test_left_over_end_target_and_keys_are_not_checked_together(self):
        # Two curve keys are "too few for a curve" only when the path is a curve.
        left = {"path": "fixed", "start": START, "end": END, "target": "mark", "key1": KEY, "key2": KEY}
        self.assertEqual(validate_motion(left)["path"], "fixed")
        with self.assertRaises(BatchError) as caught:
            validate_motion(dict(left, path="curve"))
        self.assertIn("至少要 3 個", str(caught.exception))

    def test_each_key_is_still_checked_alone(self):
        with self.assertRaises(BatchError):
            validate_motion({"path": "fixed", "start": "1,2,3"})
        with self.assertRaises(BatchError):
            validate_motion({"path": "fixed", "seconds": "0"})
        with self.assertRaises(BatchError):
            validate_motion({"path": "fixed", "fps": "5"})
        with self.assertRaises(BatchError) as caught:
            validate_motion({"path": "fix"})
        self.assertIn("fixed", str(caught.exception))

    def test_no_more_pictures_than_one_take(self):
        self.assertEqual(validate_motion({"path": "fixed", "seconds": "60", "fps": "30"})["seconds"], "60")
        self.assertEqual(validate_motion({"path": "fixed", "seconds": "90", "fps": "20"})["seconds"], "90")
        with self.assertRaises(BatchError) as caught:
            validate_motion({"path": "fixed", "seconds": "61", "fps": "30"})
        self.assertIn("定點錄影太長", str(caught.exception))
        self.assertIn("1830", str(caught.exception))
        # Without the fps in the job the ini's is not known here: the Viewer says it.
        self.assertEqual(validate_motion({"path": "fixed", "seconds": "61"})["seconds"], "61")

    def test_merge_then_validate(self):
        base = {"path": "orbit", "start": START, "target": "mark", "key1": KEY, "key2": KEY}
        merged = merge_motion(base, {"path": "fixed", "seconds": "12"})
        self.assertEqual(validate_motion(merged)["path"], "fixed")


class FixedVerdictTest(unittest.TestCase):
    def setUp(self):
        self.th = load_thresholds(ROOT / "thresholds.ini")

    def _metrics(self, kind: str, *, occluded: bool = False, frames: int = 100) -> dict:
        return {
            "position_error_m": {"max": 0.0, "count": frames},
            "pitch_agree_deg": {"max": 0.0},
            "heading_agree_deg": {"max": 0.0},
            "bank_agree_deg": {"max": 0.0},
            "missing_readback": 0,
            "missing_readback_fraction": 0.0,
            "readback_rows": frames,
            "latency_pictures": 2,
            "frame_count": {"json": frames, "csv": frames, "mp4": frames},
            "encoder_failures": 0,
            "frame_generation": {"on": False},
            "duplicate_frame_count": frames - 1,
            "black_frame_count": 0,
            "white_frame_count": 0,
            "flow_command_correlation": None,
            "start_occlusion": {
                "occluded": occluded,
                "fixed": kind == "fixed",
                "occluded_frames": frames if occluded else 0,
                "reason": "定點畫面大片單色（中位單色比例 1.00，亮度標準差 0.0）" if occluded else "",
            },
            "path_kind": kind,
        }

    def test_still_pictures_pass_for_a_fixed_take(self):
        verdict = judge(self._metrics("fixed"), self.th)
        self.assertEqual(verdict["verdict"], "PASS", verdict)
        self.assertNotIn("相關係數", verdict["summary"])
        self.assertNotIn("重複畫格", verdict["summary"])

    def test_the_same_pictures_are_still_graded_for_a_line(self):
        verdict = judge(self._metrics("line"), self.th)
        self.assertEqual(verdict["verdict"], "FAIL", verdict)
        self.assertIn("重複畫格", verdict["summary"])
        self.assertIn("相關係數算不出來", verdict["summary"])

    def test_a_flat_fixed_view_is_a_warning_never_a_fail(self):
        verdict = judge(self._metrics("fixed", occluded=True), self.th)
        self.assertEqual(verdict["verdict"], "WARN", verdict)
        self.assertIn("定點畫面大片單色", verdict["summary"])
        self.assertNotIn("起點被遮擋", verdict["summary"])
        # As a line, the whole take flat is a start that never cleared.
        line = judge(self._metrics("line", occluded=True), self.th)
        self.assertEqual(line["verdict"], "FAIL")
        self.assertIn("起點被遮擋", line["summary"])


class FixedOcclusionTest(unittest.TestCase):
    def setUp(self):
        self.th = load_thresholds(ROOT / "thresholds.ini")

    def test_path_kind(self):
        self.assertEqual(path_kind({"path": {"kind": "fixed"}}), "fixed")
        self.assertEqual(path_kind({"path": {"kind": "orbit"}}), "orbit")
        self.assertEqual(path_kind({}), "line")
        self.assertEqual(path_kind({"path": {"kind": None}}), "line")
        self.assertTrue(is_fixed({"path": {"kind": "fixed"}}))
        self.assertFalse(is_fixed({"path": {"kind": "line"}}))

    def test_a_still_textured_view_is_not_occluded(self):
        frames = [_scene() for _ in range(30)]
        with tempfile.TemporaryDirectory() as tmp:
            avi = Path(tmp) / "t.avi"
            _write_video(avi, frames)
            video = inspect_video(avi, self.th, [0.0] * 29, expected_frames=30)
            occ = start_occlusion(video, _held_rows(30), _fixed_info(30), self.th)
            self.assertTrue(occ["fixed"])
            self.assertFalse(occ["occluded"], occ)
            self.assertFalse(occ["stuck_after_move"], occ)
            self.assertEqual(occ["reason"], "定點畫面有內容")

    def test_a_flat_view_is_said_as_the_fixed_one(self):
        frames = [_wall() for _ in range(30)]
        with tempfile.TemporaryDirectory() as tmp:
            avi = Path(tmp) / "t.avi"
            _write_video(avi, frames)
            video = inspect_video(avi, self.th, [0.0] * 29, expected_frames=30)
            occ = start_occlusion(video, _held_rows(30), _fixed_info(30), self.th)
            self.assertTrue(occ["fixed"])
            self.assertTrue(occ["occluded"], occ)
            self.assertIn("定點畫面大片單色", occ["reason"])
            self.assertIn("請看縮圖確認", occ["reason"])
            self.assertNotIn("卡在起點", occ["reason"])


class FixedPipelineTest(unittest.TestCase):
    HEADER = (
        "frame,phase,x_m,y_m,z_m,heading_deg,pitch_deg,bank_deg,fov_rad,"
        "right_m,up_m,forward_m,mount_pitch_deg,mount_yaw_deg,mount_roll_deg,"
        "step,waited_pictures,sim_frames,still,confirmed,retries,set_us,picture_us,"
        "rb_x_m,rb_y_m,rb_z_m,rb_heading_deg,rb_pitch_deg,rb_bank_deg,rb_fov_rad\n"
    )

    def _take(self, folder: Path, kind: str, frames: list[np.ndarray]) -> Path:
        stem = folder / ("take-20260101-00000%d" % (1 if kind == "fixed" else 2))
        _write_video(stem.with_suffix(".mp4"), frames)
        lines = [self.HEADER]
        for i in range(len(frames)):
            lines.append("%d,move,1.25,2.5,-18,-15,-3,0,0.85,0,0,0,0,0,0,1,1,1,0,1,0,0,0,1.25,2.5,-18,-15,-3,0,0.85\n" % i)
        stem.with_suffix(".csv").write_text("".join(lines), encoding="utf-8")
        info = _fixed_info(len(frames), kind=kind)
        info.update({"mp4": stem.with_suffix(".mp4").name, "csv": stem.with_suffix(".csv").name})
        stem.with_suffix(".json").write_text(json.dumps(info), encoding="utf-8")
        return stem.with_suffix(".json")

    def test_a_held_take_passes_where_a_still_line_would_not(self):
        frames = [_scene() for _ in range(24)]
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            fixed = analyze_take(self._take(folder, "fixed", frames), out_dir=folder / "out")
            self.assertEqual(fixed["metrics"]["path_kind"], "fixed")
            self.assertEqual(fixed["verdict"], "PASS", fixed["summary"])
            self.assertFalse(fixed["metrics"]["start_occluded"])
            md = (folder / "out" / "take-20260101-000001.report.md").read_text(encoding="utf-8")
            self.assertIn("定點錄影", md)
            self.assertIn("不適用（定點錄影）", md)
            # The same pictures said to be a line that should have moved: flagged.
            line = analyze_take(self._take(folder, "line", frames), out_dir=folder / "out")
            self.assertNotEqual(line["verdict"], "PASS")
            self.assertIn("相關係數算不出來", line["summary"])


class FixedSummaryWordsTest(unittest.TestCase):
    def test_path_mode(self):
        self.assertEqual(path_mode({"path": "fixed", "seconds": "10"}, None), "定點 10 秒")
        self.assertEqual(path_mode({"path": "fixed"}, None), "定點（照 ini）")
        take = {"path": {"kind": "fixed", "fixed": {"seconds": 7.5}}}
        self.assertEqual(path_mode({"path": "fixed", "seconds": "10"}, take), "定點 7.5 秒")
        self.assertEqual(path_mode({"path": "marks"}, None), "直線 marks")

    def test_reproduction(self):
        marks = {"start_comparable": True, "end_comparable": False, "view_before": "start", "end_picture": None}
        same = {"path": {"kind": "fixed"}, "marks": dict(marks, start_picture={"same": True})}
        moved = {"path": {"kind": "fixed"}, "marks": dict(marks, start_picture={"same": False})}
        elsewhere = {"path": {"kind": "fixed"}, "marks": dict(marks, view_before="elsewhere", start_picture={"same": False})}
        self.assertEqual(reproduction_from_take(same), "一致")
        self.assertEqual(reproduction_from_take(moved), "不一致")
        self.assertEqual(reproduction_from_take(elsewhere), "未驗證")


if __name__ == "__main__":
    unittest.main()
