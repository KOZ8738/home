# Polaris Cam 0.3.12 [motion] keys (path=orbit, path=curve) through submit and decide --override.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from cam_analysis.batch import BatchError, merge_motion, read_job_ini, submit_batch, validate_motion, watch_batch
from cam_analysis.mirai import parse_overrides
from mirai_bridge import main as mirai_main
from batch_fixtures import simulate_viewer_failure, write_batch_list, write_fast_config

# Marked views as the Viewer keeps them: position (3), Pbh (3), fov.
KEYS = [
    [0, 2, 0, 0, 0, 0, 0.9],
    [-4, 2.5, 6, 3, -20, 0, 0.8],
    [-5, 3, 15, -2, -40, 5, 0.7],
    [2, 3, 22, 0, -60, 0, 0.7],
    [6, 2, 30, 4, -80, -3, 0.9],
]
START = [4, 2.5, -18, -3, -15, 0, 0.85]


def _key_text(n: int) -> str:
    return ",".join(str(v) for v in KEYS[n])


def _run(argv: list[str]) -> tuple[int, dict]:
    buf = io.StringIO()
    with redirect_stdout(buf):
        try:
            code = mirai_main(argv)
        except SystemExit as exc:
            code = int(exc.code or 0)
    return code, json.loads(buf.getvalue())


def _queue_motion(motion_dir: Path, job_id: str) -> dict:
    return read_job_ini(motion_dir / "batch" / "queue" / ("%s.ini" % job_id))["motion"]


def _failed_job(motion_dir: Path, shot_motion: dict, label: str = "curve-a") -> str:
    cfg = write_fast_config(motion_dir)
    listing = write_batch_list(motion_dir / "shots.json", [{"label": label, "motion": shot_motion}], batch_id="batch-0312")
    job_id = submit_batch(listing, motion_dir=motion_dir)["jobs"][0]["job_id"]
    simulate_viewer_failure(motion_dir, job_id, "batch-0312", label, failed={"reason": "沒有開始"})
    watch_batch(motion_dir=motion_dir, config_path=cfg, once=True, log=lambda *_: None)
    return job_id


def _decide(motion_dir: Path, job_id: str, overrides: list[str], force: bool = False) -> tuple[int, dict]:
    argv = ["decide", "--job-id", job_id, "--decision", "rerecord"]
    for item in overrides:
        argv += ["--override", item]
    if force:
        argv.append("--force")
    return _run(argv + ["--motion-dir", str(motion_dir), "--json"])


def _job_state(motion_dir: Path, job_id: str) -> dict:
    state = json.loads((motion_dir / "batch" / "state" / "batch-0312.json").read_text(encoding="utf-8"))
    return state["jobs"][job_id]


class SubmitOrbitCurveTest(unittest.TestCase):
    def test_submit_writes_orbit_and_curve_keys(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            orbit = {
                "path": "orbit",
                "orbit_from": "mount",
                "target": [0, 1.5, 10],
                "orbit_sweep": -120,
                "orbit_rise": 1.5,
                "orbit_widen": -2,
                "orbit_look": "center",
                "orbit_roll": "keep",
                "zoom": 1.25,
            }
            curve = {"path": "curve", "curve": "bezier", "curve_look": "target", "target": "ahead:25"}
            for n in range(4):
                curve["key%d" % (n + 1)] = KEYS[n]
                curve["key%d_world" % (n + 1)] = [24.1, 121.2 + n, 30]
            marked = {"path": "orbit", "target": "mark", "target_mark": KEYS[2], "target_mark_world": "24.3,121.4,32.5"}
            marked.update({"start": START, "start_world": [24.1, 121.2, 30.5], "orbit_look": "fixed", "orbit_roll": -12.5})
            listing = write_batch_list(
                motion / "shots.json",
                [
                    {"label": "orbit-a", "motion": orbit},
                    {"label": "curve-a", "motion": curve},
                    {"label": "orbit-mark", "motion": marked},
                    {"label": "curve-tangent", "motion": {"path": "curve", "curve": "catmull", "curve_look": "tangent"}},
                ],
                batch_id="batch-0312",
            )
            jobs = [job["job_id"] for job in submit_batch(listing, motion_dir=motion)["jobs"]]
            got = _queue_motion(motion, jobs[0])
            self.assertEqual(got["path"], "orbit")
            self.assertEqual(got["orbit_from"], "mount")
            self.assertEqual(got["target"], "0,1.5,10")
            self.assertEqual(got["orbit_sweep"], "-120")
            self.assertEqual(got["orbit_rise"], "1.5")
            self.assertEqual(got["orbit_widen"], "-2")
            self.assertEqual(got["orbit_look"], "center")
            self.assertEqual(got["orbit_roll"], "keep")
            got = _queue_motion(motion, jobs[1])
            self.assertEqual((got["path"], got["curve"], got["curve_look"], got["target"]), ("curve", "bezier", "target", "ahead:25"))
            self.assertEqual(got["key1"], _key_text(0))
            self.assertEqual(got["key4"], _key_text(3))
            self.assertEqual(got["key2_world"], "24.1,122.2,30")
            self.assertNotIn("key5", got)
            got = _queue_motion(motion, jobs[2])
            self.assertEqual((got["target"], got["target_mark"], got["target_mark_world"]), ("mark", _key_text(2), "24.3,121.4,32.5"))
            self.assertEqual((got["start"], got["orbit_look"], got["orbit_roll"]), (",".join(str(v) for v in START), "fixed", "-12.5"))
            got = _queue_motion(motion, jobs[3])
            self.assertEqual((got["path"], got["curve"], got["curve_look"]), ("curve", "catmull", "tangent"))
            # The Viewer's queue file: keys in MOTION_KEYS order, a curve key before its _world.
            text = (motion / "batch" / "queue" / ("%s.ini" % jobs[1])).read_text(encoding="utf-8")
            self.assertLess(text.index("curve_look="), text.index("key1="))
            self.assertLess(text.index("key1="), text.index("key1_world="))
            self.assertLess(text.index("key1_world="), text.index("key2="))

    def test_submit_refuses_bad_orbit_and_curve_values(self):
        def curve(count: int, **extra) -> dict:
            motion = {"path": "curve"}
            for n in range(count):
                motion["key%d" % (n + 1)] = KEYS[n]
            motion.update(extra)
            return motion

        bad = [
            {"path": "spiral"},
            {"path": "Orbit"},
            {"orbit_look": "sideways"},
            {"orbit_from": "there"},
            {"curve": "nurbs"},
            {"curve_look": "up"},
            {"orbit_sweep": 0},
            {"orbit_sweep": 400},
            {"orbit_sweep": "nan"},
            {"orbit_sweep": "1e999"},
            {"orbit_sweep": "９０"},
            {"orbit_rise": 401},
            {"orbit_widen": -601},
            {"orbit_roll": "tilt"},
            {"orbit_roll": 181},
            {"target": [1, 2]},
            {"target": [0, 0, 250]},
            {"target": "ahead:0"},
            {"target": "ahead:x"},
            {"target": "behind:5"},
            {"target_mark": [1, 2, 3]},
            {"key1": [1, 2, 3, 4, 5, 6]},
            {"key1": "1,2,3,4,5,6,inf"},
            {"key1_world": "1,2"},
            {"target_mark_world": "1,2,3"},
            {"start_world": "24,121,30"},
            curve(2),
            {"path": "curve", "key1": KEYS[0], "key2": KEYS[1], "key4": KEYS[3]},
            curve(3, key4_world="1,2,3"),
            curve(5, curve="bezier"),
            curve(3, curve="bezier"),
            {"key17": KEYS[0]},
            {"key0": KEYS[0]},
            {"target_world": "1,2,3"},
            {"curve_look": "target\n[job]\nid=evil"},
            {"key1": "1,2,3,4,5,6,7]\n[job"},
            {"target": "mark[x]"},
            # A blank curve key is a hole, not "use the default": leave the key out instead.
            {"path": "curve", "key1": ""},
            {"key1_world": ""},
            curve(3, key3_world=""),
            curve(3, key4=""),
        ]
        for n, motion_value in enumerate(bad):
            with self.subTest(motion=motion_value), tempfile.TemporaryDirectory() as tmp:
                motion = Path(tmp)
                listing = write_batch_list(motion / "bad.json", [{"label": "shot", "motion": motion_value}], batch_id="batch-bad-%d" % n)
                with self.assertRaises(BatchError):
                    submit_batch(listing, motion_dir=motion)
                self.assertFalse(list((motion / "batch" / "queue").glob("*.ini")))

    def test_whole_motion_checks_and_partial_overrides(self):
        ok = {"path": "curve", "curve": "bezier"}
        for n in range(4):
            ok["key%d" % (n + 1)] = KEYS[n]
        self.assertEqual(validate_motion(ok)["key4"], _key_text(3))
        # An override alone is checked key by key; how keys go together is the merged job's.
        self.assertEqual(parse_overrides(["key2=%s" % _key_text(1)]), {"key2": _key_text(1)})
        self.assertEqual(parse_overrides(["start_world=24,121,30"]), {"start_world": "24,121,30"})
        with self.assertRaises(BatchError):
            parse_overrides(["orbit_look=sideways"])
        with self.assertRaises(BatchError):
            parse_overrides(["key2=1,2,3"])
        # Returned as validate_motion keeps them, the form a submitted job is saved in.
        self.assertEqual(parse_overrides(["seconds= 6 ", "path=orbit"]), {"seconds": "6", "path": "orbit"})
        # A start / end mark may still be blanked (back to the Viewer's own); a curve key may not.
        self.assertEqual(parse_overrides(["start=", "end_world="]), {"start": "", "end_world": ""})
        for blank in ("key1=", "key3_world=", "key16= "):
            with self.subTest(override=blank), self.assertRaises(BatchError):
                parse_overrides([blank])
        self.assertEqual(validate_motion({"start": "", "start_world": ""}), {"start": "", "start_world": ""})

    def test_merge_motion_keeps_marks_and_curves_whole(self):
        job = {"path": "curve", "seconds": "5", "start": _key_text(0), "start_world": "1,2,3"}
        for n in range(5):
            job["key%d" % (n + 1)] = _key_text(n)
            job["key%d_world" % (n + 1)] = "24,%d,30" % n
        merged = merge_motion(job, {"key1": _key_text(4), "key2": _key_text(3), "key3": _key_text(2)})
        self.assertEqual([k for k in merged if k.startswith("key")], ["key1", "key2", "key3"])
        self.assertEqual(merged["key1"], _key_text(4))
        merged = merge_motion(job, {"start": _key_text(1)})
        self.assertEqual(merged["start"], _key_text(1))
        self.assertNotIn("start_world", merged)
        self.assertEqual(merged["key5_world"], "24,4,30")
        merged = merge_motion(job, {"seconds": "6"})
        self.assertEqual(merged, {**job, "seconds": "6"})


class DecideOverrideOrbitCurveTest(unittest.TestCase):
    def test_override_turns_a_line_into_an_orbit(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            job_id = _failed_job(motion, {"seconds": 4, "fps": 10, "path": "mount"}, label="line-a")
            code, payload = _decide(
                motion,
                job_id,
                ["path=orbit", "orbit_sweep=-120", "orbit_look=center", "orbit_from=mount", "target=ahead:25", "orbit_roll=10"],
            )
            self.assertEqual(code, 0, payload)
            got = read_job_ini(Path(payload["queue_ini"]))["motion"]
            self.assertEqual(
                (got["path"], got["orbit_sweep"], got["orbit_look"], got["orbit_from"], got["target"], got["orbit_roll"]),
                ("orbit", "-120", "center", "mount", "ahead:25", "10"),
            )
            self.assertEqual((got["seconds"], got["fps"]), ("4", "10"))

    def test_override_a_curve_job(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            shot = {"path": "curve", "curve": "catmull", "curve_look": "keys", "seconds": 6, "fps": 10}
            for n in range(5):
                shot["key%d" % (n + 1)] = KEYS[n]
                shot["key%d_world" % (n + 1)] = [24, n, 30]
            job_id = _failed_job(motion, shot)
            # curve=bezier needs 4, 7, ... keys: five are refused, the job is left as it was.
            code, payload = _decide(motion, job_id, ["curve=bezier"])
            self.assertEqual(code, 1)
            self.assertFalse(payload["ok"])
            self.assertFalse(list((motion / "batch" / "queue").glob("*-a2.ini")))
            # New keys are a new curve: four of them, bezier, looking along the way.
            keys = ["key%d=%s" % (n + 1, _key_text(n)) for n in range(4)]
            code, payload = _decide(motion, job_id, ["curve=bezier", "curve_look=tangent"] + keys)
            self.assertEqual(code, 0, payload)
            got = read_job_ini(Path(payload["queue_ini"]))["motion"]
            self.assertEqual((got["path"], got["curve"], got["curve_look"]), ("curve", "bezier", "tangent"))
            self.assertEqual([k for k in got if k.startswith("key")], ["key1", "key2", "key3", "key4"])
            self.assertEqual(got["key4"], _key_text(3))

    def test_override_refuses_bad_values_and_injection(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            shot = {"path": "curve", "seconds": 6, "fps": 10}
            for n in range(4):
                shot["key%d" % (n + 1)] = KEYS[n]
            job_id = _failed_job(motion, shot)
            for bad in (
                ["path=spiral"],
                ["orbit_look=sideways"],
                ["curve=nurbs"],
                ["curve_look=up"],
                ["orbit_sweep=nan"],
                ["orbit_sweep=0"],
                ["target=ahead:-5"],
                ["key2=%s" % _key_text(1)],
                ["key1=1,2,3,4,5,6"],
                ["curve_look=target\n[job]\nid=evil"],
                ["key1=%s]" % _key_text(0)],
                ["key17=%s" % _key_text(0)],
                ["target_world=1,2,3"],
                ["key1="],
                ["key2_world="],
            ):
                with self.subTest(override=bad):
                    code, payload = _decide(motion, job_id, bad)
                    self.assertEqual(code, 1)
                    self.assertFalse(payload["ok"])
                    self.assertFalse(list((motion / "batch" / "queue").glob("*-a2.ini")))

    def test_refused_forced_rerecord_keeps_the_queued_attempt(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            shot = {"path": "curve", "curve": "catmull", "seconds": 6, "fps": 10}
            for n in range(5):
                shot["key%d" % (n + 1)] = KEYS[n]
            job_id = _failed_job(motion, shot)
            code, payload = _decide(motion, job_id, [])
            self.assertEqual(code, 0, payload)
            queued = payload["new_job_id"]
            queue_ini = motion / "batch" / "queue" / ("%s.ini" % queued)
            self.assertTrue(queue_ini.is_file())
            self.assertEqual(_job_state(motion, queued)["status"], "queued")
            # --force would cancel the queued a2 for a new attempt; curve=bezier with five
            # keys is refused, and the refusal must come before anything is cancelled.
            code, payload = _decide(motion, job_id, ["curve=bezier"], force=True)
            self.assertEqual(code, 1, payload)
            self.assertFalse(payload["ok"])
            self.assertTrue(queue_ini.is_file())
            self.assertEqual(_job_state(motion, queued)["status"], "queued")
            self.assertEqual(_job_state(motion, job_id)["next_job_id"], queued)
            self.assertEqual(sorted(p.name for p in (motion / "batch" / "queue").glob("*.ini")), [queue_ini.name])
            # A good forced rerecord still replaces it.
            code, payload = _decide(motion, job_id, ["curve_look=tangent"], force=True)
            self.assertEqual(code, 0, payload)
            self.assertFalse(queue_ini.exists())
            self.assertEqual(_job_state(motion, queued)["status"], "cancelled")
            self.assertTrue(Path(payload["queue_ini"]).is_file())


if __name__ == "__main__":
    unittest.main()
