# Read-only checks against known takes, if they are on this PC: copied to a
# temporary folder and analysed there, the originals compared before and after.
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
# 0.3.12, 03-orbit-center at night: pitched 14.6° up into a dark sky, the
# picture's median flow stays low the whole move while the readback follows
# the command to 1.4 mm. Was FAIL as an occluded start.
NIGHT_SKY_TAKE = "take-20261218-233930"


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
            # Not only the flat opening: the readback follows, and the picture
            # breaks out of the wall mid-move.
            self.assertTrue(occ["readback_follows"], occ)
            self.assertTrue(occ["break_out"], occ)
            self.assertFalse(occ["low_texture"], occ)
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

    def test_night_sky_take_is_not_an_occluded_start(self):
        folder = default_motion_dir()
        sources = [folder / (NIGHT_SKY_TAKE + ext) for ext in (".json", ".csv", ".mp4")]
        if not all(p.is_file() for p in sources):
            self.skipTest("本機沒有 " + NIGHT_SKY_TAKE)
        before = {p.name: _digest(p) for p in sources}
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            for src in sources:
                shutil.copy2(src, work / src.name)
            result = analyze_take(work / sources[0].name, out_dir=work)
            occ = result["metrics"]["start_occlusion"]
            self.assertFalse(result["metrics"]["start_occluded"], occ)
            self.assertEqual(result["verdict"], "PASS", result["reasons"])
            self.assertFalse(any("起點被遮擋" in r for r in result["reasons"]))
            # The picture alone still reads as stuck; the CSV explains it.
            self.assertTrue(occ["stuck_after_move"], occ)
            self.assertGreaterEqual(occ["stuck_run"], 100)
            self.assertFalse(occ["flat_start"], occ)
            self.assertTrue(occ["readback_follows"], occ)
            self.assertFalse(occ["break_out"], occ)
            self.assertTrue(occ["low_texture"], occ)
            self.assertEqual(occ["occluded_frames"], 0)
            self.assertEqual(result["metrics"]["frame_count"], {"json": 210, "csv": 210, "mp4": 210})
            self.assertEqual(result["metrics"]["missing_readback"], 0)
            self.assertLess(result["metrics"]["position_error_m"]["max"], 0.002)
            self.assertGreater(result["metrics"]["flow_command_correlation"], 0.8)
            md = (work / (NIGHT_SKY_TAKE + ".report.md")).read_text(encoding="utf-8")
            self.assertTrue([line for line in md.splitlines() if line.strip()][-1].startswith("PASS"))
        after = {p.name: _digest(p) for p in sources}
        self.assertEqual(before, after)


if __name__ == "__main__":
    unittest.main()
