# Unit tests for polaris_cam_cast_export.py's parts that need no Blender (and no stage).
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
#   python -B tools/polaris-cam/blender/test_polaris_cam_cast_export.py
#
# Every place and name here is made up: no stage scene is read, and nothing is written outside a
# temporary folder.

import json
import math
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

sys.dont_write_bytecode = True  # no __pycache__ beside the script
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import polaris_cam_cast_export as C  # noqa: E402


class FrameTests(unittest.TestCase):
    def test_apron_to_aircraft(self):
        # The stage's origin is the ground under the nose tip: 30 m ahead of the reference point and
        # 5 m below it. +X is the aircraft's left, +Y aft.
        right, up, forward = C.apron_to_aircraft(0.0, 0.0, 0.0, 30.0, 5.0)
        self.assertEqual((right, up, forward), (-0.0, -5.0, 30.0))
        right, up, forward = C.apron_to_aircraft(2.0, -8.0, 1.0, 30.0, 5.0)
        self.assertEqual((right, up, forward), (-2.0, -4.0, 38.0))  # 8 m in front of the nose, on the aircraft's left
        self.assertEqual(C.apron_to_aircraft(-3.0, 4.0, 0.0, 30.0, 5.0)[0], 3.0)

    def test_facings(self):
        # Seen from above, 0 the way the nose points, 90 to the aircraft's right.
        self.assertEqual(C.aircraft_facing(0, 1), 0)
        self.assertAlmostEqual(C.aircraft_facing(1, 0), 90)
        self.assertAlmostEqual(C.aircraft_facing(-1, 0), -90)
        self.assertAlmostEqual(C.aircraft_facing(0, -1), 180)
        # On the apron stage the audience's way (-Y) is the aircraft's forward, its -X the aircraft's right.
        self.assertAlmostEqual(C.apron_facing(0, -1), 0)
        self.assertAlmostEqual(C.apron_facing(-1, 0), 90)
        self.assertAlmostEqual(C.apron_facing(1, 0), -90)
        self.assertAlmostEqual(C.apron_facing(0, 1), 180)
        # A performer turned 12° counterclockwise (seen from above) on the stage faces 12° to the aircraft's left.
        a = math.radians(12)
        self.assertAlmostEqual(C.apron_facing(math.sin(a), -math.cos(a)), -12)

    def test_wrap180_and_zero(self):
        self.assertEqual(C.wrap180(190), -170)
        self.assertEqual(C.wrap180(-180), 180)
        self.assertEqual(C.wrap180(540), 180)
        self.assertEqual(C.wrap180(-190), 170)
        self.assertEqual(str(C.plus_zero(-0.0001, 3)), "0.0")

    def test_character_name(self):
        self.assertEqual(C.character_name("星野 主唱", "a1"), "星野")
        self.assertEqual(C.character_name("晴美\u3000鍵盤手（站）", "a2"), "晴美")
        self.assertEqual(C.character_name("  ", "a3"), "a3")
        self.assertEqual(C.character_name(None, "a4"), "a4")

    def test_alignment_from_outline(self):
        outline = {"format": C.OUTLINE_FORMAT, "format_version": 1, "nose_forward_m": 32.5, "ground_m": 4.9}
        self.assertEqual(C.alignment_from_outline(outline), (32.5, 4.9))
        for bad in ({"format": "polaris-cam-cast"}, [], {"format": C.OUTLINE_FORMAT, "nose_forward_m": 1},
                    {"format": C.OUTLINE_FORMAT, "nose_forward_m": float("nan"), "ground_m": 1}):
            with self.assertRaises(C.CastError):
                C.alignment_from_outline(bad)


class DocumentTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="polaris-cast-test-")

    def tearDown(self):
        shutil.rmtree(self.folder, ignore_errors=True)

    def document(self):
        return C.cast_document([
            C.character("星野", -0.0, -4.4, 40.123456, facing=0.0, height=1.7, id="a1", label="星野 主唱"),
            C.character("晴美", -2.5, -4.4, 39.5, facing=372.504),
            C.character("No facing", 1, -4.4, 38, id=""),
        ], source={"blend": "made up"}, notes=["a note"])

    def test_document(self):
        d = self.document()
        self.assertEqual(d["format"], C.FORMAT)
        self.assertEqual(d["format_version"], 1)
        self.assertEqual(d["units"], "m")
        first, second, third = d["characters"]
        self.assertEqual(first, {"name": "星野", "right": 0.0, "up": -4.4, "forward": 40.123, "facing": 0.0, "height": 1.7,
                                 "id": "a1", "label": "星野 主唱"})
        self.assertFalse(math.copysign(1, first["right"]) < 0, "0, never -0")
        self.assertEqual(second["facing"], 12.5)
        self.assertEqual(second["height"], C.DEFAULT_HEIGHT)
        self.assertNotIn("facing", third)
        self.assertNotIn("id", third)
        self.assertEqual(d["notes"], ["a note"])
        self.assertIn("90 to the right", d["axes"])
        self.assertEqual(C.check_cast(d), [])
        with self.assertRaises(C.CastError):
            C.cast_document([])

    def test_check_cast(self):
        good = self.document()

        def problems(change):
            d = json.loads(json.dumps(good))
            change(d)
            return C.check_cast(d)

        self.assertEqual(C.check_cast([]), ["not a JSON object"])
        self.assertTrue(problems(lambda d: d.update(format="polaris-cam-aircraft-outline")))
        self.assertEqual(problems(lambda d: d.pop("format")), [], "format may be left out")
        for version in (0, "1", 1.5, True, None):
            self.assertTrue(problems(lambda d, v=version: d.update(format_version=v)), version)
        self.assertTrue(problems(lambda d: d.update(characters={})))
        self.assertTrue(problems(lambda d: d["characters"].append(1)))
        self.assertTrue(problems(lambda d: d["characters"][0].update(name=" \u3000 ")))
        self.assertTrue(problems(lambda d: d["characters"][0].update(right="0")))
        self.assertTrue(problems(lambda d: d["characters"][0].update(up=True)))
        self.assertTrue(problems(lambda d: d["characters"][0].update(forward=1e6)))
        self.assertTrue(problems(lambda d: d["characters"][0].pop("forward")))
        self.assertTrue(problems(lambda d: d["characters"][0].update(facing="north")))
        self.assertEqual(problems(lambda d: d["characters"][0].update(facing=None)), [])
        for height in (0, -1, 10.5, "1.7"):
            self.assertTrue(problems(lambda d, h=height: d["characters"][0].update(height=h)), height)
        self.assertEqual(problems(lambda d: d["characters"][0].update(height=10)), [])

    def test_written_whole_in_utf8_never_into_a_repository(self):
        path = os.path.join(self.folder, "Polaris Cam", "cast.json")
        C.write_json_atomic(path, self.document())
        with open(path, encoding="utf-8") as f:
            text = f.read()
        self.assertIn("星野", text, "names as they are, not \\u escapes")
        self.assertEqual(C.check_cast(json.loads(text)), [])
        self.assertEqual([n for n in os.listdir(os.path.dirname(path)) if n.endswith(".tmp")], [])
        repo = os.path.join(self.folder, "repo")
        os.makedirs(os.path.join(repo, ".git"))
        inside = os.path.join(repo, "cast.json")
        with self.assertRaises(C.CastError):
            C.write_json_atomic(inside, self.document())
        self.assertFalse(os.path.exists(inside))
        self.assertIsNotNone(C.inside_git_repo(os.path.abspath(__file__)), "this script's own folder is in the repository")

    def test_read_alignment_and_default_paths(self):
        outline = os.path.join(self.folder, "aircraft_outline.json")
        with open(outline, "w", encoding="utf-8-sig") as f:  # a BOM is read too
            json.dump({"format": C.OUTLINE_FORMAT, "format_version": 1, "nose_forward_m": 30.25, "ground_m": 4.5}, f)
        self.assertEqual(C.read_alignment(outline), (30.25, 4.5))
        with mock.patch.dict(os.environ, {"LOCALAPPDATA": self.folder}):
            self.assertEqual(C.default_out_path(), os.path.join(self.folder, "Polaris Cam", "cast.json"))
            self.assertEqual(C.default_outline_path(), os.path.join(self.folder, "Polaris Cam", "aircraft_outline.json"))

    def test_summary(self):
        lines = C.summary(self.document(), "cast.json")
        self.assertIn("3 characters", lines[0])
        self.assertTrue(any("星野" in line for line in lines))
        self.assertIn("NOTE: a note", lines)


if __name__ == "__main__":
    unittest.main()
