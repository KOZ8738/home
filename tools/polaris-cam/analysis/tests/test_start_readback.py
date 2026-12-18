# The start-occlusion check with the CSV first and the optical flow beside it:
# a slow picture the readback explains (night sky, sea) is not an occluded
# start; a flat opening, a picture that breaks out of a wall mid-move, or a
# stuck start with no readback to explain it still is.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import math
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from cam_analysis.config import load_thresholds  # noqa: E402
from cam_analysis.metrics import command_steps, readback_follows  # noqa: E402
from cam_analysis.verdict import judge  # noqa: E402
from cam_analysis.video import _break_out, start_occlusion  # noqa: E402

INFO = {"response": {"latency_pictures": [3, 3]}}


def _rows(moves: list[float], *, lead: int = 30, tail: int = 30, readback: str = "follow", pitch: float = 14.6) -> list[dict]:
    """A take's CSV rows: still for ``lead``, then one row per step in
    ``moves`` (metres along y), then still for ``tail``. readback: ``follow``
    (rb_* the given pose, give or take 0.1 mm), ``none`` (no rb_*), ``stuck``
    (rb_* kept at the start), or ``off`` (rb_* 5 cm beside the given pose)."""
    ys = [0.0] * lead
    y = 0.0
    for step in moves:
        y += step
        ys.append(y)
    ys.extend([y] * tail)
    rows = []
    for i, y in enumerate(ys):
        phase = "lead" if i < lead else ("move" if i < lead + len(moves) else "tail")
        row = {
            "frame": str(i),
            "phase": phase,
            "x_m": "1.5",
            "y_m": repr(y),
            "z_m": "-0.5",
            "heading_deg": "359.95",
            "pitch_deg": repr(pitch),
            "bank_deg": "0",
        }
        if readback == "follow":
            wobble = 0.0001 if i % 2 else -0.0001
            row.update(rb_x_m=repr(1.5 + wobble), rb_y_m=repr(y), rb_z_m="-0.5", rb_heading_deg="-0.05",
                       rb_pitch_deg=repr(pitch + 0.001), rb_bank_deg="0.01")
        elif readback == "stuck":
            row.update(rb_x_m="1.5", rb_y_m="0.0", rb_z_m="-0.5", rb_heading_deg="359.95", rb_pitch_deg=repr(pitch), rb_bank_deg="0")
        elif readback == "off":
            row.update(rb_x_m="1.5", rb_y_m=repr(y + 0.05), rb_z_m="-0.5", rb_heading_deg="359.95", rb_pitch_deg=repr(pitch), rb_bank_deg="0")
        else:
            row.update(rb_x_m="", rb_y_m="", rb_z_m="", rb_heading_deg="", rb_pitch_deg="", rb_bank_deg="")
        rows.append(row)
    return rows


def _eased(count: int, peak: float) -> list[float]:
    """An eased move: steps rising from nothing to ``peak`` and back."""
    return [peak * math.sin(math.pi * (k + 1) / (count + 1)) ** 2 for k in range(count)]


def _video(rows: list[dict], flow_of, *, luma_std: float = 38.6, mono: float = 0.57) -> dict:
    """What inspect_video gives start_occlusion: per-picture flow (flow_of(i,
    step), step the commanded step into picture i), and an opening that is
    not flat unless asked."""
    steps = command_steps(rows)
    full = [0.0] + steps
    return {
        "flow_median": [0.0] + [flow_of(i, full[i]) for i in range(1, len(rows))],
        "command_steps": steps,
        "luma_std": [luma_std] * len(rows),
        "mono_fraction": [mono] * len(rows),
    }


def _sky(i: int, step: float) -> float:
    """take-20261218-233930's picture: pitched up into a dark night sky, the
    median flow follows the command but never reaches stuck_flow (0.002 still,
    about 0.054 at the fastest)."""
    return 0.002 + 0.06 * step


class NightSkyTest(unittest.TestCase):
    def setUp(self):
        self.th = load_thresholds(ROOT / "thresholds.ini")
        self.moves = _eased(150, 0.85)

    def test_new_thresholds_are_read(self):
        self.assertAlmostEqual(self.th["start"]["readback_path_fraction"], 0.5)
        self.assertAlmostEqual(self.th["start"]["break_out_gain_ratio"], 5.0)

    def test_readback_that_follows_explains_a_slow_sky(self):
        rows = _rows(self.moves)
        occ = start_occlusion(_video(rows, _sky), rows, INFO, self.th)
        # The picture alone still says stuck (as 233930's did: 145 pictures)...
        self.assertTrue(occ["stuck_after_move"], occ)
        self.assertGreaterEqual(occ["stuck_run"], 100)
        # ... and the CSV says the camera went where it was told, with no break-out.
        self.assertTrue(occ["readback_follows"], occ)
        self.assertFalse(occ["break_out"], occ)
        self.assertIsNone(occ["break_out_gain_ratio"])  # the run ended as the move did
        self.assertTrue(occ["low_texture"], occ)
        self.assertFalse(occ["occluded"], occ)
        self.assertEqual(occ["occluded_frames"], 0)
        self.assertIn("低紋理", occ["reason"])
        self.assertNotIn("卡在起點", occ["reason"])
        check = occ["readback_check"]
        self.assertAlmostEqual(check["readback_m"], check["commanded_m"], delta=0.05 * check["commanded_m"])
        self.assertLess(check["max_position_m"], 0.001)
        self.assertLess(check["max_angle_deg"], 0.02)  # heading 359.95 against -0.05 is no difference
        verdict = judge({"frame_count": {"json": len(rows), "csv": len(rows), "mp4": len(rows)}, "flow_command_correlation": 0.88,
                         "position_error_m": {"max": 0.0014, "count": len(rows)}, "missing_readback": 0,
                         "readback_rows": len(rows), "start_occlusion": occ}, self.th)
        self.assertEqual(verdict["verdict"], "PASS", verdict)

    def test_the_same_sky_with_no_readback_still_counts(self):
        rows = _rows(self.moves, readback="none")
        occ = start_occlusion(_video(rows, _sky), rows, INFO, self.th)
        self.assertFalse(occ["readback_follows"], occ)
        self.assertFalse(occ["low_texture"])
        self.assertTrue(occ["occluded"], occ)
        self.assertIn("幾乎不動", occ["reason"])
        self.assertGreater(occ["occluded_frames"], 100)

    def test_a_readback_off_the_command_does_not_explain_it(self):
        rows = _rows(self.moves, readback="off")
        occ = start_occlusion(_video(rows, _sky), rows, INFO, self.th)
        self.assertFalse(occ["readback_follows"], occ)
        self.assertGreater(occ["readback_check"]["max_position_m"], 0.04)
        self.assertTrue(occ["occluded"], occ)

    def test_a_readback_stuck_at_the_start_does_not_explain_it(self):
        rows = _rows(self.moves, readback="stuck")
        occ = start_occlusion(_video(rows, _sky), rows, INFO, self.th)
        self.assertFalse(occ["readback_follows"], occ)
        self.assertTrue(occ["occluded"], occ)

    def test_a_stuck_readback_within_tolerance_of_a_slow_start_does_not_pass(self):
        # 7 pictures of 2.5 mm: the stuck readback stays within 2 cm of every
        # given pose, but it went nowhere.
        rows = _rows([0.0025] * 7 + [0.05] * 20, readback="stuck")
        check = readback_follows(rows, 30, 37, position_m=0.02, angle_deg=0.25)
        self.assertLessEqual(check["max_position_m"], 0.02)
        self.assertEqual(check["readback_m"], 0.0)
        self.assertFalse(check["follows"])
        rows = _rows([0.0025] * 7 + [0.05] * 20)
        self.assertTrue(readback_follows(rows, 30, 37, position_m=0.02, angle_deg=0.25)["follows"])

    def test_the_path_fraction_is_the_ini_s(self):
        rows = _rows(self.moves)
        th = load_thresholds(ROOT / "thresholds.ini")
        th["start"]["readback_path_fraction"] = 1.5  # asks more than any readback goes
        occ = start_occlusion(_video(rows, _sky), rows, INFO, th)
        self.assertFalse(occ["readback_follows"])
        self.assertTrue(occ["occluded"])


class BreakOutTest(unittest.TestCase):
    """A camera that starts in a wall: the picture does not move, then all at
    once does as the camera comes out, the readback normal all along
    (take-20261215-200816: 29 pictures stuck, then flow per step about 290
    times what it was)."""

    def setUp(self):
        self.th = load_thresholds(ROOT / "thresholds.ini")
        self.moves = _eased(150, 0.15)
        self.lead = 30

    def wall(self, out_at: int):
        def flow(i: int, step: float) -> float:
            return 0.001 if i < out_at else 40.0 * step

        return flow

    def test_breaking_out_mid_move_counts_even_with_the_readback(self):
        rows = _rows(self.moves, lead=self.lead)
        occ = start_occlusion(_video(rows, self.wall(64), luma_std=40.0, mono=0.3), rows, INFO, self.th)
        self.assertFalse(occ["flat_start"], occ)
        self.assertTrue(occ["readback_follows"], occ)
        self.assertTrue(occ["break_out"], occ)
        self.assertGreater(occ["break_out_gain_ratio"], 100)
        self.assertFalse(occ["low_texture"])
        self.assertTrue(occ["occluded"], occ)
        self.assertEqual(occ["first_clear_csv_frame"], 64)
        self.assertEqual(occ["first_clear_picture"], 65)
        self.assertEqual(occ["occluded_frames"], 64)
        self.assertIn("突然脫出", occ["reason"])
        self.assertIn("約前 64 張仍像卡在起點", occ["reason"])

    def test_a_flat_opening_counts_whatever_the_readback_says(self):
        rows = _rows(self.moves, lead=self.lead)
        occ = start_occlusion(_video(rows, self.wall(64), luma_std=17.5, mono=0.53), rows, INFO, self.th)
        self.assertTrue(occ["flat_start"])
        self.assertTrue(occ["occluded"])
        self.assertIn("大片單色", occ["reason"])
        # A flat opening with a picture that only moves slowly, explained by
        # the readback: still counted, for the opening.
        occ = start_occlusion(_video(rows, _sky, luma_std=17.5, mono=0.53), rows, INFO, self.th)
        self.assertTrue(occ["flat_start"])
        self.assertTrue(occ["low_texture"])
        self.assertTrue(occ["occluded"], occ)
        self.assertIn("大片單色", occ["reason"])

    def test_a_gradual_wake_up_is_no_break_out(self):
        # A slow start on far scenery: the flow per step stays the same, it
        # only crosses stuck_flow (0.08) once the camera is fast enough.
        moves = [0.002 + 0.0015 * k for k in range(40)] + [0.06] * 60
        rows = _rows(moves, lead=self.lead)
        far = lambda _i, step: 0.001 + 4.0 * step  # noqa: E731
        occ = start_occlusion(_video(rows, far), rows, INFO, self.th)
        self.assertTrue(occ["stuck_after_move"], occ)
        self.assertGreaterEqual(occ["stuck_run"], 8)
        self.assertIsNotNone(occ["first_clear_csv_frame"])  # it ended mid-move...
        self.assertLess(occ["break_out_gain_ratio"], 2.0)  # ... with no jump
        self.assertFalse(occ["break_out"])
        self.assertTrue(occ["low_texture"])
        self.assertFalse(occ["occluded"], occ)
        # Without a readback it is counted, as before.
        rows = _rows(moves, lead=self.lead, readback="none")
        self.assertTrue(start_occlusion(_video(rows, far), rows, INFO, self.th)["occluded"])

    def test_the_break_out_ratio_is_the_ini_s(self):
        rows = _rows(self.moves, lead=self.lead)
        th = load_thresholds(ROOT / "thresholds.ini")
        th["start"]["break_out_gain_ratio"] = 1e12
        occ = start_occlusion(_video(rows, self.wall(64), luma_std=40.0, mono=0.3), rows, INFO, th)
        self.assertFalse(occ["break_out"])
        self.assertTrue(occ["low_texture"])
        self.assertFalse(occ["occluded"])


class HelpersTest(unittest.TestCase):
    def test_break_out_needs_a_run_that_ended_with_the_camera_moving(self):
        flow = [0.0, 0.001, 0.001, 0.001, 2.0, 2.0, 0.0]
        steps = [0.0, 0.01, 0.01, 0.01, 0.01, 0.01, 0.0]
        self.assertGreater(_break_out(flow, steps, 1, 4, 0.002, 8), 1000)
        self.assertIsNone(_break_out(flow, steps, 1, 6, 0.002, 8))  # ended as the move did
        self.assertIsNone(_break_out(flow, steps, 1, 7, 0.002, 8))  # lasted to the end
        steady = [0.0, 0.04, 0.04, 0.04, 0.04, 0.04, 0.0]
        self.assertAlmostEqual(_break_out(steady, steps, 1, 4, 0.002, 8), 1.0)

    def test_readback_follows_wants_every_row_s_readback(self):
        rows = _rows([0.01] * 20, lead=5, tail=5)
        self.assertTrue(readback_follows(rows, 6, 20, position_m=0.02, angle_deg=0.25)["follows"])
        rows[12]["rb_z_m"] = ""
        self.assertFalse(readback_follows(rows, 6, 20, position_m=0.02, angle_deg=0.25)["follows"])
        self.assertFalse(readback_follows(rows, 13, 20, position_m=0.02, angle_deg=0.25)["follows"])  # the row before counts
        self.assertTrue(readback_follows(rows, 14, 20, position_m=0.02, angle_deg=0.25)["follows"])
        rows[12]["rb_z_m"] = "-0.5"
        rows[15]["rb_pitch_deg"] = repr(14.6 + 0.3)
        check = readback_follows(rows, 6, 20, position_m=0.02, angle_deg=0.25)
        self.assertFalse(check["follows"])
        self.assertAlmostEqual(check["max_angle_deg"], 0.3, places=6)
        self.assertFalse(readback_follows(rows, 6, 6, position_m=0.02, angle_deg=0.25)["follows"])  # nothing to vouch for
        self.assertFalse(readback_follows(rows, 6, len(rows) + 1, position_m=0.02, angle_deg=0.25)["follows"])
        still = _rows([], lead=10, tail=0)
        self.assertFalse(readback_follows(still, 1, 10, position_m=0.02, angle_deg=0.25)["follows"])  # no command


if __name__ == "__main__":
    unittest.main()
