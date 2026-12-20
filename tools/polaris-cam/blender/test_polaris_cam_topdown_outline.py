# Unit tests for polaris_cam_topdown_outline.py's parts that need no Blender (and no aircraft).
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
#   python -B tools/polaris-cam/blender/test_polaris_cam_topdown_outline.py
#
# Every shape here is made up: no MSFS model is read, and nothing is written outside a temporary folder.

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

import polaris_cam_topdown_outline as O  # noqa: E402


def rectangle(x0, y0, x1, y1):
    """Two triangles covering the rectangle (right x0..x1, forward y0..y1)."""
    return [[(x0, y0), (x1, y0), (x1, y1)], [(x0, y0), (x1, y1), (x0, y1)]]


def turned(points, degrees, about=(0.0, 0.0)):
    a = math.radians(degrees)
    c, s = math.cos(a), math.sin(a)
    return [(about[0] + (x - about[0]) * c - (y - about[1]) * s, about[1] + (x - about[0]) * s + (y - about[1]) * c) for x, y in points]


def bounds(polygon):
    xs = [p[0] for p in polygon]
    ys = [p[1] for p in polygon]
    return min(xs), max(xs), min(ys), max(ys)


class OutlineTests(unittest.TestCase):
    def test_rectangle(self):
        polygons = O.outline_from_triangles(rectangle(-5, -2, 5, 2))
        self.assertEqual(len(polygons), 1)
        polygon = polygons[0]
        area = O.polygon_area(polygon)
        self.assertGreater(area, 0, "counterclockwise, y up")
        self.assertAlmostEqual(area, 40, delta=1.0)
        left, right, back, front = bounds(polygon)
        for got, want in ((left, -5), (right, 5), (back, -2), (front, 2)):
            self.assertAlmostEqual(got, want, delta=0.15)
        self.assertLessEqual(len(polygon), 12, "straight sides are one edge each")

    def test_turned_shape_is_simplified_close_to_its_line(self):
        corners = turned([(-10, -3), (10, -3), (10, 3), (-10, 3)], 30)
        triangles = [[corners[0], corners[1], corners[2]], [corners[0], corners[2], corners[3]]]
        polygons = O.outline_from_triangles(triangles)
        self.assertEqual(len(polygons), 1)
        polygon = polygons[0]
        self.assertAlmostEqual(O.polygon_area(polygon), 120, delta=120 * 0.05)
        self.assertLessEqual(len(polygon), 24, "a slope traced in steps becomes one edge")
        # Every point within a cell and the tolerance of the rectangle's own edges.
        back = turned(polygon, -30)
        for x, y in back:
            off = min(abs(abs(x) - 10) if abs(y) <= 3.2 else 99, abs(abs(y) - 3) if abs(x) <= 10.2 else 99)
            self.assertLess(off, 2 * O.DEFAULT_CELL + O.DEFAULT_TOLERANCE, (x, y))

    def test_hole_filled(self):
        # A square ring 10 m across with a 6 m hole: only its outside is kept.
        ring = rectangle(-5, -5, 5, -3) + rectangle(-5, 3, 5, 5) + rectangle(-5, -3, -3, 3) + rectangle(3, -3, 5, 3)
        polygons = O.outline_from_triangles(ring)
        self.assertEqual(len(polygons), 1)
        self.assertAlmostEqual(O.polygon_area(polygons[0]), 100, delta=3)

    def test_pieces_largest_first_gaps_closed_specks_dropped(self):
        apart = O.outline_from_triangles(rectangle(0, 0, 2, 2) + rectangle(10, 0, 16, 3))
        self.assertEqual(len(apart), 2)
        self.assertGreater(O.polygon_area(apart[0]), O.polygon_area(apart[1]))
        self.assertAlmostEqual(O.polygon_area(apart[0]), 18, delta=1.5)
        # A gap of one cell (0.1 m) between two parts is closed: one piece.
        joined = O.outline_from_triangles(rectangle(0, 0, 4, 2) + rectangle(4.1, 0, 8, 2))
        self.assertEqual(len(joined), 1)
        self.assertAlmostEqual(O.polygon_area(joined[0]), 16, delta=1.5)
        # A speck of 0.2 x 0.2 m on its own is left out.
        speck = O.outline_from_triangles(rectangle(0, 0, 4, 2) + rectangle(9, 9, 9.2, 9.2))
        self.assertEqual(len(speck), 1)

    def test_bad_triangles(self):
        with self.assertRaises(O.OutlineError):
            O.outline_from_triangles([])
        with self.assertRaises(O.OutlineError):
            O.outline_from_triangles([[(0, 0), (float("nan"), 1), (1, 1)]])
        with self.assertRaises(O.OutlineError):
            O.outline_from_triangles(rectangle(0, 0, 1, 1), cell=0)
        # A triangle that is not a number is left out, the others kept.
        kept = O.outline_from_triangles(rectangle(0, 0, 3, 3) + [[(0, 0), (float("inf"), 1), (1, 1)]])
        self.assertEqual(len(kept), 1)

    def test_boundary_loops_at_a_corner(self):
        np = O.np
        # Two cells that meet only at a corner: two loops, each a cell, counterclockwise.
        grid = np.zeros((2, 2), dtype=bool)
        grid[0, 0] = grid[1, 1] = True
        loops = O.boundary_loops(grid)
        self.assertEqual(len(loops), 2)
        for loop in loops:
            self.assertEqual(len(loop), 4)
            self.assertAlmostEqual(O.polygon_area(loop), 1)
        # A hole's edge goes round clockwise.
        ring = np.ones((3, 3), dtype=bool)
        ring[1, 1] = False
        areas = sorted(O.polygon_area(loop) for loop in O.boundary_loops(ring))
        self.assertEqual(areas, [-1, 9])

    def test_fill_holes(self):
        np = O.np
        ring = np.ones((5, 5), dtype=bool)
        ring[1:4, 1:4] = False
        ring[2, 2] = True
        self.assertTrue(O.fill_holes(ring).all())
        open_ring = ring.copy()
        open_ring[0, 2] = False  # the hole reaches the edge: it is outside
        self.assertFalse(O.fill_holes(open_ring)[1, 1])

    def test_simplify_loop(self):
        square = [(x, 0) for x in range(0, 10)] + [(10, y) for y in range(0, 10)] + [(x, 10) for x in range(10, 0, -1)] + [(0, y) for y in range(10, 0, -1)]
        simple = O.simplify_loop(square, 0.01)
        self.assertEqual(sorted(simple), [(0, 0), (0, 10), (10, 0), (10, 10)])
        self.assertAlmostEqual(O.polygon_area(simple), 100)
        self.assertEqual(O.simplify_loop([(0, 0), (1, 0), (0, 1)], 1), [(0, 0), (1, 0), (0, 1)])


class DocumentTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="polaris-outline-test-")

    def tearDown(self):
        shutil.rmtree(self.folder, ignore_errors=True)

    def document(self):
        polygons = O.outline_from_triangles(rectangle(-3, -30, 3, 30) + rectangle(-30, -5, 30, 5))
        return O.outline_document(polygons, "測試機", nose=(0.0, 30.0, -1.0), ground_m=4.5, ground_from="flight_model.cfg",
                                  up_range=(-4.5, 12.0), source={"aircraft": "made up"}, warnings=["a warning"])

    def test_fields(self):
        d = self.document()
        self.assertEqual(d["format"], O.FORMAT)
        self.assertEqual(d["format_version"], 1)
        self.assertEqual(d["units"], "m")
        self.assertEqual(d["name"], "測試機")
        self.assertEqual(d["nose_forward_m"], 30.0)
        self.assertEqual(d["nose_tip"], [0.0, 30.0, -1.0])
        self.assertEqual(d["ground_m"], 4.5)
        self.assertEqual(d["bounds"]["up"], [-4.5, 12.0])
        self.assertEqual(d["warnings"], ["a warning"])
        self.assertIn("never put it in a repository", d["note"])
        # What Polaris Cam reads (motion_overlay.hpp parse_outline): polygons of [right, forward] numbers.
        self.assertTrue(1 <= len(d["polygons"]) <= 64)
        for polygon in d["polygons"]:
            self.assertGreaterEqual(len(polygon), 3)
            for point in polygon:
                self.assertEqual(len(point), 2)
                self.assertTrue(all(isinstance(v, float) and abs(v) <= 1000 for v in point))
        left, right = d["bounds"]["right"]
        back, front = d["bounds"]["forward"]
        self.assertAlmostEqual(left, -30, delta=0.15)
        self.assertAlmostEqual(right, 30, delta=0.15)
        self.assertAlmostEqual(back, -30, delta=0.15)
        self.assertAlmostEqual(front, 30, delta=0.15)
        with self.assertRaises(O.OutlineError):
            O.outline_document([], "nothing")

    def test_written_whole_in_utf8_never_into_a_repository(self):
        path = os.path.join(self.folder, "Polaris Cam", "aircraft_outline.json")
        written = O.write_json_atomic(path, self.document())
        self.assertEqual(written, os.path.abspath(path))
        with open(path, encoding="utf-8") as f:
            text = f.read()
        self.assertIn("測試機", text, "names as they are, not \\u escapes")
        self.assertEqual(json.loads(text)["format"], O.FORMAT)
        self.assertEqual([n for n in os.listdir(os.path.dirname(path)) if n.endswith(".tmp")], [])
        # A folder in a git work tree (a .git folder, or a worktree's .git file, above it): refused, nothing written.
        repo = os.path.join(self.folder, "repo")
        os.makedirs(os.path.join(repo, ".git"))
        inside = os.path.join(repo, "tools", "aircraft_outline.json")
        with self.assertRaises(O.OutlineError):
            O.write_json_atomic(inside, self.document())
        self.assertFalse(os.path.exists(inside))
        worktree = os.path.join(self.folder, "worktree")
        os.makedirs(worktree)
        with open(os.path.join(worktree, ".git"), "w") as f:
            f.write("gitdir: elsewhere\n")
        self.assertEqual(O.inside_git_repo(os.path.join(worktree, "a", "b.json")), worktree)
        self.assertIsNotNone(O.inside_git_repo(os.path.abspath(__file__)), "this script's own folder is in the repository")

    def test_default_path(self):
        with mock.patch.dict(os.environ, {"LOCALAPPDATA": self.folder}):
            self.assertEqual(O.default_out_path(), os.path.join(self.folder, "Polaris Cam", "aircraft_outline.json"))


if __name__ == "__main__":
    unittest.main()
