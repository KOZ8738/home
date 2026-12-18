# Regression tests for the b15dda0 review: locks, encoding, paths, validation.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from batch_run import main as batch_main
from cam_analysis.atomic import atomic_write_json
from cam_analysis.batch import BatchError, process_result_file, submit_batch, watch_batch
from cam_analysis.mirai import decide
from cam_analysis.pipeline import analyze_take as real_analyze
from mirai_bridge import main as mirai_main
from batch_fixtures import (
    simulate_viewer_failure,
    simulate_viewer_success,
    write_batch_list,
    write_fast_config,
    write_take,
)


def _cli(script: str, argv: list[str]) -> subprocess.CompletedProcess:
    env = os.environ.copy()
    env.pop("PYTHONUTF8", None)
    env.pop("PYTHONIOENCODING", None)
    return subprocess.run(
        # The tests' own -B goes to the child too: no __pycache__ left behind.
        [sys.executable, *(["-B"] if sys.dont_write_bytecode else []), str(ROOT / script), *argv],
        capture_output=True,
        env=env,
        cwd=str(ROOT),
    )


class ReviewFixTest(unittest.TestCase):
    def test_submit_is_all_or_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            listing = write_batch_list(
                motion / "shots.json",
                [
                    {"label": "one", "motion": {"seconds": 4}},
                    {"label": "two", "motion": {"seconds": 4}},
                    {"label": "three", "motion": {"not_a_key": 1}},
                ],
                batch_id="batch-partial",
            )
            with self.assertRaises(BatchError):
                submit_batch(listing, motion_dir=motion)
            queue = motion / "batch" / "queue"
            leftover = list(queue.glob("*.ini")) if queue.exists() else []
            self.assertEqual(leftover, [])
            self.assertFalse((motion / "batch" / "state" / "batch-partial.json").exists())

    def test_duplicate_label_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            listing = write_batch_list(
                motion / "shots.json",
                [
                    {"label": "dup", "motion": {"seconds": 4}},
                    {"label": "dup", "motion": {"seconds": 5}},
                ],
                batch_id="batch-dup",
            )
            with self.assertRaises(BatchError):
                submit_batch(listing, motion_dir=motion)
            queue = motion / "batch" / "queue"
            self.assertEqual(list(queue.glob("*.ini")) if queue.exists() else [], [])

    def test_rejects_nan_inf_and_fullwidth_digits(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            cases = [
                {"seconds": "nan"},
                {"zoom": "inf"},
                {"move": "nan,1e999,0"},
                {"fps": "３０"},
                {"seconds": "1_0"},
                {"settle": 121},
                {"confirm": 2},
                {"camera": -1},
                {"lead": -1},
                {"tail": -0.5},
            ]
            for index, motion_cfg in enumerate(cases):
                listing = write_batch_list(
                    motion / ("bad-%d.json" % index),
                    [{"label": "shot", "motion": motion_cfg}],
                    batch_id="batch-num-%d" % index,
                )
                with self.assertRaises(BatchError):
                    submit_batch(listing, motion_dir=motion)
            queue = motion / "batch" / "queue"
            self.assertEqual(list(queue.glob("*.ini")) if queue.exists() else [], [])

    def test_ini_is_utf8_crlf_without_bom(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "taxi-straight-01", "motion": {"seconds": 4, "usercfg": "設定"}}],
                batch_id="batch-ini",
            )
            submitted = submit_batch(listing, motion_dir=motion)
            path = Path(submitted["jobs"][0]["queue_ini"])
            raw = path.read_bytes()
            self.assertFalse(raw.startswith(b"\xef\xbb\xbf"))
            self.assertIn(b"\r\n", raw)
            self.assertNotIn(b"\n", raw.replace(b"\r\n", b""))
            self.assertIn("設定".encode("utf-8"), raw)

    def test_utf8_stdout_survives_non_big5_label(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "录像テスト", "motion": {"seconds": 4}}],
                batch_id="batch-utf8",
            )
            proc = _cli(
                "batch_run.py",
                ["--json", "submit", "--list", str(listing), "--motion-dir", str(motion)],
            )
            self.assertEqual(proc.returncode, 0, proc.stderr.decode("utf-8", "replace"))
            payload = json.loads(proc.stdout.decode("utf-8"))
            self.assertTrue(payload["ok"])
            self.assertEqual(payload["jobs"][0]["label"], "录像テスト")
            status = _cli("mirai_bridge.py", ["batch-status", "--batch-id", "batch-utf8", "--motion-dir", str(motion)])
            self.assertEqual(status.returncode, 0, status.stderr.decode("utf-8", "replace"))
            body = json.loads(status.stdout.decode("utf-8"))
            self.assertEqual(body["latest"][0]["label"], "录像テスト")

    def test_result_path_traversal_is_ignored(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            cfg = write_fast_config(motion)
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "safe", "motion": {"seconds": 4}}],
                batch_id="batch-safejob",
            )
            submitted = submit_batch(listing, motion_dir=motion)
            job_id = submitted["jobs"][0]["job_id"]
            done = motion / "batch" / "done"
            done.mkdir(parents=True, exist_ok=True)
            evil = {
                "schema": 1,
                "job_id": "..\\..\\escaped",
                "batch_id": "batch-safejob",
                "label": "safe",
                "attempt": 1,
                "ok": False,
                "summary": "nope",
            }
            (done / ("%s.result.json" % job_id)).write_text(json.dumps(evil), encoding="utf-8")
            counts = watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
            self.assertEqual(counts.get("errors"), 0)
            self.assertFalse((motion / "escaped.notify.json").exists())
            self.assertFalse((motion.parent / "escaped.notify.json").exists())
            outbox = motion / "batch" / "mirai" / "outbox"
            leaked = list(outbox.glob("*escaped*")) if outbox.exists() else []
            self.assertEqual(leaked, [])

            mismatch = dict(evil)
            mismatch["job_id"] = "other-job"
            (done / ("%s.result.json" % job_id)).write_text(json.dumps(mismatch), encoding="utf-8")
            watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
            self.assertFalse((outbox / "other-job.notify.json").exists() if outbox.exists() else False)

    def test_take_json_outside_motion_fails_without_writing(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp) / "motion"
            outside = Path(tmp) / "outside"
            motion.mkdir()
            outside.mkdir()
            cfg = write_fast_config(motion)
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "escape", "motion": {"seconds": 4, "fps": 10}}],
                batch_id="batch-escape",
            )
            submitted = submit_batch(listing, motion_dir=motion)
            job_id = submitted["jobs"][0]["job_id"]
            take = write_take(outside, "take-outside")
            simulate_viewer_success(motion, job_id, take.with_suffix(".json"), "batch-escape", "escape")
            watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
            self.assertFalse((outside / "take-outside.report.json").exists())
            state = json.loads((motion / "batch" / "state" / "batch-escape.json").read_text(encoding="utf-8"))
            self.assertEqual(state["jobs"][job_id]["status"], "failed")
            notify = json.loads(
                (motion / "batch" / "mirai" / "outbox" / ("%s.notify.json" % job_id)).read_text(encoding="utf-8")
            )
            self.assertEqual(notify["event"], "take_failed")

    def test_missing_take_times_out_to_failed(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            cfg = motion / "fast.ini"
            cfg.write_text(
                "[watch]\npoll_seconds = 1\nstable_seconds = 0.05\nonce_timeout_seconds = 2\n"
                "take_wait_seconds = 0.2\nanalyze_retry_limit = 2\n",
                encoding="utf-8",
            )
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "missing", "motion": {"seconds": 4}}],
                batch_id="batch-missing",
            )
            submitted = submit_batch(listing, motion_dir=motion)
            job_id = submitted["jobs"][0]["job_id"]
            done = motion / "batch" / "done"
            done.mkdir(parents=True, exist_ok=True)
            queue_ini = motion / "batch" / "queue" / ("%s.ini" % job_id)
            if queue_ini.is_file():
                queue_ini.replace(done / queue_ini.name)
            result = {
                "schema": 1,
                "job_id": job_id,
                "batch_id": "batch-missing",
                "label": "missing",
                "attempt": 1,
                "ok": True,
                "cancelled": False,
                "take_stem": "take-never",
                "take_json": str((motion / "take-never.json").resolve()),
                "failed_json": None,
                "summary": "ok",
            }
            (done / ("%s.result.json" % job_id)).write_text(json.dumps(result), encoding="utf-8")
            process_result_file(
                done / ("%s.result.json" % job_id),
                motion_dir=motion,
                config_path=cfg,
                stable_seconds=0.05,
                log=lambda *_: None,
            )
            time.sleep(0.25)
            status = process_result_file(
                done / ("%s.result.json" % job_id),
                motion_dir=motion,
                config_path=cfg,
                stable_seconds=0.05,
                log=lambda *_: None,
            )
            self.assertEqual(status, "processed")
            state = json.loads((motion / "batch" / "state" / "batch-missing.json").read_text(encoding="utf-8"))
            self.assertEqual(state["jobs"][job_id]["status"], "failed")
            notify = json.loads(
                (motion / "batch" / "mirai" / "outbox" / ("%s.notify.json" % job_id)).read_text(encoding="utf-8")
            )
            self.assertEqual(notify["event"], "take_failed")

    def test_repeated_analyze_errors_become_failed(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            cfg = motion / "fast.ini"
            cfg.write_text(
                "[watch]\npoll_seconds = 1\nstable_seconds = 0.05\nonce_timeout_seconds = 2\n"
                "take_wait_seconds = 30\nanalyze_retry_limit = 2\n",
                encoding="utf-8",
            )
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "boom", "motion": {"seconds": 4, "fps": 10}}],
                batch_id="batch-boom",
            )
            submitted = submit_batch(listing, motion_dir=motion)
            job_id = submitted["jobs"][0]["job_id"]
            take = write_take(motion, "take-20261217-090000")
            result_path = simulate_viewer_success(motion, job_id, take.with_suffix(".json"), "batch-boom", "boom")
            with patch("cam_analysis.batch.analyze_take", side_effect=RuntimeError("decoder exploded")):
                first = process_result_file(result_path, motion_dir=motion, config_path=cfg, stable_seconds=0.05, log=lambda *_: None)
                second = process_result_file(result_path, motion_dir=motion, config_path=cfg, stable_seconds=0.05, log=lambda *_: None)
            self.assertEqual(first, "pending")
            self.assertEqual(second, "processed")
            state = json.loads((motion / "batch" / "state" / "batch-boom.json").read_text(encoding="utf-8"))
            self.assertEqual(state["jobs"][job_id]["status"], "failed")

    def test_decide_during_other_job_analysis_is_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            cfg = write_fast_config(motion)
            listing = write_batch_list(
                motion / "shots.json",
                [
                    {"label": "shot-a", "motion": {"seconds": 4, "fps": 10}},
                    {"label": "shot-b", "motion": {"seconds": 4, "fps": 10}},
                ],
                batch_id="batch-race",
            )
            submitted = submit_batch(listing, motion_dir=motion)
            job_a = submitted["jobs"][0]["job_id"]
            job_b = submitted["jobs"][1]["job_id"]
            simulate_viewer_failure(motion, job_a, "batch-race", "shot-a", failed={"reason": "nope"})
            watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
            take = write_take(motion, "take-20261217-091500")
            result_b = simulate_viewer_success(motion, job_b, take.with_suffix(".json"), "batch-race", "shot-b")

            started = threading.Event()
            release = threading.Event()

            def slow_analyze(path, **kwargs):
                started.set()
                release.wait(8)
                return real_analyze(path, **kwargs)

            outcome = {}

            def worker():
                with patch("cam_analysis.batch.analyze_take", side_effect=slow_analyze):
                    outcome["status"] = process_result_file(
                        result_b,
                        motion_dir=motion,
                        config_path=cfg,
                        stable_seconds=0.05,
                        log=lambda *_: None,
                    )

            thread = threading.Thread(target=worker)
            thread.start()
            self.assertTrue(started.wait(8))
            decided = decide(job_a, "重錄", motion_dir=motion)
            self.assertEqual(decided["decision"], "rerecord")
            release.set()
            thread.join(10)
            self.assertEqual(outcome.get("status"), "processed")
            state = json.loads((motion / "batch" / "state" / "batch-race.json").read_text(encoding="utf-8"))
            self.assertEqual(state["jobs"][job_a]["status"], "rerecord_requested")
            self.assertEqual(state["jobs"][job_a]["next_job_id"], decided["new_job_id"])
            queued = list((motion / "batch" / "queue").glob("*-a2.ini"))
            self.assertEqual(len(queued), 1)

    def test_atomic_replace_retries_permission_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "state.json"
            calls = {"n": 0}
            real_replace = os.replace

            def flaky(src, dst):
                calls["n"] += 1
                if calls["n"] < 3:
                    raise PermissionError("locked")
                return real_replace(src, dst)

            with patch("cam_analysis.atomic.os.replace", side_effect=flaky):
                atomic_write_json(path, {"ok": True})
            self.assertTrue(path.is_file())
            self.assertGreaterEqual(calls["n"], 3)
            leftovers = list(Path(tmp).glob("*.tmp"))
            self.assertEqual(leftovers, [])

    def test_failed_pass_requires_force_and_force_cancels_queue(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            cfg = write_fast_config(motion)
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "shot-a", "motion": {"seconds": 4, "fps": 10}}],
                batch_id="batch-force",
            )
            submitted = submit_batch(listing, motion_dir=motion)
            job_id = submitted["jobs"][0]["job_id"]
            simulate_viewer_failure(motion, job_id, "batch-force", "shot-a")
            watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
            with self.assertRaises(BatchError):
                decide(job_id, "過", motion_dir=motion)
            rerecord = decide(job_id, "重錄", motion_dir=motion)
            child = rerecord["new_job_id"]
            self.assertTrue((motion / "batch" / "queue" / ("%s.ini" % child)).is_file())
            passed = decide(job_id, "pass", force=True, motion_dir=motion)
            self.assertEqual(passed["decision"], "pass")
            self.assertFalse((motion / "batch" / "queue" / ("%s.ini" % child)).exists())
            state = json.loads((motion / "batch" / "state" / "batch-force.json").read_text(encoding="utf-8"))
            self.assertEqual(state["jobs"][job_id]["status"], "passed")
            self.assertEqual(state["latest_by_label"]["shot-a"], job_id)
            self.assertEqual(state["jobs"][child]["status"], "cancelled")

    def test_mirai_argparse_errors_are_json(self):
        proc = _cli("mirai_bridge.py", ["decide", "--job-id", "x"])
        self.assertEqual(proc.returncode, 1)
        payload = json.loads(proc.stdout.decode("utf-8"))
        self.assertFalse(payload["ok"])
        unknown = _cli("mirai_bridge.py", ["not-a-command"])
        self.assertEqual(unknown.returncode, 2)
        body = json.loads(unknown.stdout.decode("utf-8"))
        self.assertFalse(body["ok"])

    def test_watch_json_keyboardinterrupt_is_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            with patch("batch_run.watch_batch", side_effect=KeyboardInterrupt):
                buf_code = None
                import io
                from contextlib import redirect_stdout

                buf = io.StringIO()
                with redirect_stdout(buf):
                    buf_code = batch_main(["watch", "--json", "--motion-dir", str(motion)])
            self.assertEqual(buf_code, 0)
            payload = json.loads(buf.getvalue())
            self.assertTrue(payload["ok"])
            self.assertTrue(payload.get("stopped"))


if __name__ == "__main__":
    unittest.main()
