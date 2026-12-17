# Regression tests for the aed66c7 review: stale locks, force chains, rollback, take media paths.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from cam_analysis import lock as lock_mod
from cam_analysis.batch import BatchError, submit_batch, watch_batch, write_job_ini
from cam_analysis.lock import ExclusiveLock, LockError
from cam_analysis.mirai import decide
from batch_fixtures import (
    simulate_viewer_failure,
    simulate_viewer_success,
    write_batch_list,
    write_fast_config,
    write_take,
)


def _age(path: Path, seconds: float) -> None:
    old = time.time() - seconds
    os.utime(path, (old, old))


class StaleLockTest(unittest.TestCase):
    def test_live_owner_old_lock_times_out_cleanly(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "x.lock"
            holder = ExclusiveLock(path, stale_seconds=0.1)
            holder.acquire()
            try:
                _age(path, 120)
                self.assertTrue(lock_mod._pid_alive(os.getpid()))
                self.assertFalse(lock_mod._lock_stale(path, 0.1))
                waiter = ExclusiveLock(path, timeout=0.3, stale_seconds=0.1)
                started = time.monotonic()
                with self.assertRaises(LockError):
                    waiter.acquire()
                elapsed = time.monotonic() - started
                self.assertLess(elapsed, 2.0)
                self.assertGreaterEqual(elapsed, 0.25)
                self.assertTrue(path.is_file())
            finally:
                holder.release()
            self.assertFalse(path.exists())

    def test_undeletable_stale_lock_still_honours_timeout(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "x.lock"
            path.write_text("999999 deadbeef 0\n", encoding="utf-8")
            _age(path, 120)
            waiter = ExclusiveLock(path, timeout=0.3)
            started = time.monotonic()
            with patch.object(lock_mod, "_pid_alive", return_value=False), patch.object(
                Path, "unlink", side_effect=PermissionError(32, "in use")
            ):
                with self.assertRaises(LockError):
                    waiter.acquire()
            self.assertLess(time.monotonic() - started, 2.0)

    def test_dead_owner_lock_is_taken_over(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "x.lock"
            path.write_text("999999 deadbeef 0\n", encoding="utf-8")
            _age(path, 5)
            with patch.object(lock_mod, "_pid_alive", return_value=False):
                with ExclusiveLock(path, timeout=1.0):
                    owner = lock_mod._read_owner(path)
                    self.assertEqual(owner[0], os.getpid())
            self.assertFalse(path.exists())

    def test_ownerless_lock_is_stale_only_after_stale_seconds(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "x.lock"
            path.write_text("garbage\n", encoding="utf-8")
            self.assertFalse(lock_mod._lock_stale(path, 90))
            _age(path, 120)
            self.assertTrue(lock_mod._lock_stale(path, 90))

    def test_release_does_not_remove_someone_elses_lock(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "x.lock"
            mine = ExclusiveLock(path)
            mine.acquire()
            os.close(mine._fd)
            mine._fd = os.open(os.devnull, os.O_WRONLY)  # keep release() symmetric
            path.unlink()
            path.write_text("%d othertoken 0\n" % os.getpid(), encoding="utf-8")
            mine.release()
            self.assertTrue(path.is_file())

    @unittest.skipUnless(os.name == "nt", "Windows only")
    def test_windows_pid_probe(self):
        self.assertTrue(lock_mod._pid_alive(os.getpid()))
        self.assertTrue(lock_mod._pid_alive(4))  # System: may be unqueryable, must not read as dead
        self.assertFalse(lock_mod._pid_alive(0x7FFFFFF0))  # no such process


class ForceChainTest(unittest.TestCase):
    def test_force_pass_after_two_force_rerecords_clears_all_queued(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            cfg = write_fast_config(motion)
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "shot-a", "motion": {"seconds": 4, "fps": 10}}],
                batch_id="batch-chain",
            )
            job_id = submit_batch(listing, motion_dir=motion)["jobs"][0]["job_id"]
            simulate_viewer_failure(motion, job_id, "batch-chain", "shot-a")
            watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
            queue = motion / "batch" / "queue"
            a2 = decide(job_id, "rerecord", motion_dir=motion)["new_job_id"]
            a3 = decide(job_id, "rerecord", force=True, motion_dir=motion)["new_job_id"]
            self.assertNotEqual(a2, a3)
            # The second force rerecord already drops the still-queued a2.
            self.assertFalse((queue / ("%s.ini" % a2)).exists())
            self.assertTrue((queue / ("%s.ini" % a3)).is_file())
            # Even if a2's INI had survived (older state), force pass must remove both.
            state_file = motion / "batch" / "state" / "batch-chain.json"
            state = json.loads(state_file.read_text(encoding="utf-8"))
            state["jobs"][a2]["status"] = "queued"
            state_file.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
            write_job_ini(queue / ("%s.ini" % a2), "[job]\r\njob_id=%s\r\n" % a2)

            decide(job_id, "pass", force=True, motion_dir=motion)
            self.assertFalse((queue / ("%s.ini" % a2)).exists())
            self.assertFalse((queue / ("%s.ini" % a3)).exists())
            state = json.loads(state_file.read_text(encoding="utf-8"))
            self.assertEqual(state["jobs"][a2]["status"], "cancelled")
            self.assertEqual(state["jobs"][a3]["status"], "cancelled")
            self.assertEqual(state["jobs"][job_id]["status"], "passed")
            self.assertEqual(state["latest_by_label"]["shot-a"], job_id)

    def test_force_rerecord_refused_when_child_started(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            cfg = write_fast_config(motion)
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "shot-a", "motion": {"seconds": 4, "fps": 10}}],
                batch_id="batch-started",
            )
            job_id = submit_batch(listing, motion_dir=motion)["jobs"][0]["job_id"]
            simulate_viewer_failure(motion, job_id, "batch-started", "shot-a")
            watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
            a2 = decide(job_id, "rerecord", motion_dir=motion)["new_job_id"]
            running = motion / "batch" / "running"
            running.mkdir(parents=True, exist_ok=True)
            (motion / "batch" / "queue" / ("%s.ini" % a2)).replace(running / ("%s.ini" % a2))
            with self.assertRaises(BatchError):
                decide(job_id, "rerecord", force=True, motion_dir=motion)
            with self.assertRaises(BatchError):
                decide(job_id, "pass", force=True, motion_dir=motion)
            self.assertTrue((running / ("%s.ini" % a2)).is_file())


class SubmitRollbackTest(unittest.TestCase):
    def test_ini_write_failure_removes_state_and_allows_resubmit(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "one", "motion": {"seconds": 4}}, {"label": "two", "motion": {"seconds": 4}}],
                batch_id="batch-rollback",
            )
            import cam_analysis.batch as batch_mod

            real = batch_mod.write_job_ini
            calls = {"n": 0}

            def flaky(path, text):
                calls["n"] += 1
                if calls["n"] == 2:
                    raise OSError("disk full")
                return real(path, text)

            with patch.object(batch_mod, "write_job_ini", side_effect=flaky):
                with self.assertRaises(OSError):
                    submit_batch(listing, motion_dir=motion)
            self.assertFalse((motion / "batch" / "state" / "batch-rollback.json").exists())
            self.assertEqual(list((motion / "batch" / "queue").glob("*.ini")), [])
            again = submit_batch(listing, motion_dir=motion)
            self.assertEqual(again["batch_id"], "batch-rollback")
            self.assertEqual(len(list((motion / "batch" / "queue").glob("*.ini"))), 2)


class TakeMediaBoundaryTest(unittest.TestCase):
    def _run(self, key: str):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp) / "motion"
            outside = Path(tmp) / "outside"
            motion.mkdir()
            cfg = write_fast_config(motion)
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "media", "motion": {"seconds": 4, "fps": 10}}],
                batch_id="batch-media",
            )
            job_id = submit_batch(listing, motion_dir=motion)["jobs"][0]["job_id"]
            take = write_take(motion, "take-media")
            foreign = write_take(outside, "take-foreign")
            info_path = take.with_suffix(".json")
            info = json.loads(info_path.read_text(encoding="utf-8"))
            suffix = ".csv" if key == "csv" else ".mp4"
            info[key] = os.path.relpath(foreign.with_suffix(suffix), motion)
            info_path.write_text(json.dumps(info), encoding="utf-8")
            simulate_viewer_success(motion, job_id, info_path, "batch-media", "media")
            with patch("cam_analysis.batch.analyze_take") as analyze:
                watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
                analyze.assert_not_called()
            state = json.loads((motion / "batch" / "state" / "batch-media.json").read_text(encoding="utf-8"))
            self.assertEqual(state["jobs"][job_id]["status"], "failed")
            notify = json.loads(
                (motion / "batch" / "mirai" / "outbox" / ("%s.notify.json" % job_id)).read_text(encoding="utf-8")
            )
            self.assertEqual(notify["event"], "take_failed")

    def test_csv_outside_motion_is_rejected(self):
        self._run("csv")

    def test_mp4_outside_motion_is_rejected(self):
        self._run("mp4")


if __name__ == "__main__":
    unittest.main()
