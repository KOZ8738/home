# Read-only check against the known 0.3.7 take, if it is on this PC.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import hashlib
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from cam_analysis.pipeline import analyze_take
from cam_analysis.take_io import default_motion_dir

TAKE = "take-20261215-200816"


def _digest(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


class LiveTakeTest(unittest.TestCase):
    def test_known_take_detects_occluded_start(self):
        folder = default_motion_dir()
        src_json = folder / (TAKE + ".json")
        src_csv = folder / (TAKE + ".csv")
        src_mp4 = folder / (TAKE + ".mp4")
        if not (src_json.is_file() and src_csv.is_file() and src_mp4.is_file()):
            self.skipTest("本機沒有 " + TAKE)
        before = {p.name: _digest(p) for p in (src_json, src_csv, src_mp4)}
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            for src in (src_json, src_csv, src_mp4):
                shutil.copy2(src, work / src.name)
            result = analyze_take(work / src_json.name, out_dir=work)
            self.assertTrue(result["metrics"]["start_occluded"], result["metrics"]["start_occlusion"])
            self.assertIn(result["verdict"], {"WARN", "FAIL"})
            self.assertTrue(any("起點被遮擋" in r for r in result["reasons"]))
            occ = result["metrics"]["start_occlusion"]
            self.assertGreaterEqual(occ["occluded_frames"], 60)
            self.assertLessEqual(occ["occluded_frames"], 68)
            self.assertGreaterEqual(occ["first_clear_picture"], 63)
            self.assertLessEqual(occ["first_clear_picture"], 67)
            self.assertEqual(result["metrics"]["duplicate_frame_count"], 0)
            self.assertEqual(result["metrics"]["frame_count"]["mp4"], 210)
            pictures = [item["picture"] for item in result["metrics"]["contact_frames"]]
            self.assertEqual(pictures[0], 1)
            self.assertEqual(pictures[-1], 210)
            corr = result["metrics"]["flow_command_correlation"]
            self.assertIsNotNone(corr)
            self.assertGreater(corr, 0.8)
            contact = work / (TAKE + ".contact.jpg")
            self.assertTrue(contact.is_file())
            self.assertLessEqual(contact.stat().st_size, 2_000_000)
            md = (work / (TAKE + ".report.md")).read_text(encoding="utf-8")
            last = [line for line in md.splitlines() if line.strip()][-1]
            self.assertTrue(last.startswith(("WARN", "FAIL")))
        after = {p.name: _digest(p) for p in (src_json, src_csv, src_mp4)}
        self.assertEqual(before, after)


if __name__ == "__main__":
    unittest.main()
