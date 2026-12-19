# Level 2 round 3: the Python watchdog over running\, failure_kind, the
# automatic retry, poisoned jobs and the breaker, the Viewer's alerts into the
# MIRAI outbox, the world offset check, the table's notification status, and
# [motion] output_dir.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from cam_analysis import batch as batch_mod  # noqa: E402
from cam_analysis import lock as lock_mod  # noqa: E402
from cam_analysis.batch import (  # noqa: E402
    VIEWER_GONE_SUMMARY,
    batch_dirs,
    ensure_batch_dirs,
    load_state,
    reap_stale_running,
    request_viewer_batch,
    resolve_motion_dir,
    save_state,
    submit_batch,
    summarize_failed,
    watch_batch,
)
from cam_analysis.config import load_thresholds, output_dir_folder  # noqa: E402
from cam_analysis.mirai import batch_status, ingest_alerts, list_pending, mark_notified, notify_status_of_label  # noqa: E402
from cam_analysis.metrics import world_offsets  # noqa: E402
from cam_analysis.pipeline import analyze_take  # noqa: E402
from cam_analysis.smoke import summarize_batch  # noqa: E402
from cam_analysis.take_io import default_motion_dir  # noqa: E402
from cam_analysis.verdict import judge  # noqa: E402
from batch_fixtures import (  # noqa: E402
    simulate_viewer_failure,
    simulate_viewer_success,
    write_batch_list,
    write_fast_config,
    write_take,
)
from batch_run import main as batch_run_main  # noqa: E402

# HOMEAI src/cam-notify.js (read only; not changed here): what it takes from the outbox.
NOTIFY_RE = re.compile(r'^[^\\/:*?"<>|]{1,200}\.notify\.json$', re.IGNORECASE)
ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,4095}$")
JOB_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$")
EVENTS = {"take_ready", "take_failed", "batch_complete"}
VERDICTS = {"PASS", "WARN", "FAIL"}

LIMITS = {"running_grace_seconds": 10.0, "viewer_stale_seconds": 60.0, "running_job_timeout_seconds": 600.0}
QUIET = lambda *_: None  # noqa: E731


def _iso(stamp: float) -> str:
    return datetime.fromtimestamp(stamp).astimezone().isoformat(timespec="seconds")


def _heartbeat(motion: Path, *, pid: int = 4242, state: str = "recording", active: str | None = None, updated: float | None = None) -> None:
    payload = {
        "schema": 1,
        "pid": pid,
        "state": state,
        "active_job_id": active,
        "batch_id": "wd",
        "failure_kind": None,
        "updated_at": _iso(time.time() if updated is None else updated),
    }
    (motion / "batch" / "viewer.heartbeat.json").write_text(json.dumps(payload), encoding="utf-8")


def _submit(folder: Path, motion: Path, labels: list[str], batch_id: str) -> list[str]:
    listing = write_batch_list(folder / ("%s.json" % batch_id), [{"label": label, "motion": {"seconds": 4}} for label in labels], batch_id=batch_id)
    return [job["job_id"] for job in submit_batch(listing, motion_dir=motion)["jobs"]]


def _claim(motion: Path, job_id: str) -> Path:
    """What the Viewer's claim_next does: queue\\<id>.ini -> running\\<id>.ini."""
    batch = motion / "batch"
    target = batch / "running" / ("%s.ini" % job_id)
    (batch / "queue" / ("%s.ini" % job_id)).replace(target)
    return target


def _queue(motion: Path) -> list[str]:
    return sorted(p.name for p in (motion / "batch" / "queue").glob("*.ini"))


def _notify(motion: Path, job_id: str) -> dict:
    return json.loads((motion / "batch" / "mirai" / "outbox" / ("%s.notify.json" % job_id)).read_text(encoding="utf-8"))


class WatchdogTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self._tmp.name)
        self.motion = self.folder / "motion"
        self.job_id = _submit(self.folder, self.motion, ["01-wd"], "wd")[0]
        self.running = _claim(self.motion, self.job_id)
        self.result = self.motion / "batch" / "done" / ("%s.result.json" % self.job_id)

    def tearDown(self):
        self._tmp.cleanup()

    def reap(self, now: float) -> dict:
        return reap_stale_running(motion_dir=self.motion, limits=LIMITS, now=now, log=QUIET)

    def assert_reaped(self, why: str) -> dict:
        self.assertFalse(self.running.exists())
        self.assertTrue((self.motion / "batch" / "done" / ("%s.ini" % self.job_id)).is_file())
        result = json.loads(self.result.read_text(encoding="utf-8"))
        self.assertEqual(result["job_id"], self.job_id)
        self.assertEqual(result["batch_id"], "wd")
        self.assertEqual(result["label"], "01-wd")
        self.assertEqual(result["attempt"], 1)
        self.assertIs(result["ok"], False)
        self.assertIs(result["cancelled"], False)
        self.assertEqual(result["failure_kind"], "viewer_gone")
        self.assertEqual(result["summary"], VIEWER_GONE_SUMMARY)
        self.assertIn(why, result["reap_reason"])
        self.assertFalse(list((self.motion / "batch" / "pending").glob("*.running.json")))
        return result

    def test_dead_pid_is_reaped_only_after_the_grace_twice(self):
        t0 = time.time()
        _heartbeat(self.motion, active=self.job_id, updated=t0)
        with patch.object(lock_mod, "_pid_alive", return_value=False):
            self.assertEqual(self.reap(t0)["waiting"], 1)
            self.assertEqual(self.reap(t0 + 5)["waiting"], 1)
            self.assertEqual(self.reap(t0 + 11)["alive"], 1)  # suspected, not yet for a whole grace
            self.assertTrue(self.running.is_file())
            self.assertFalse(self.result.exists())
            self.assertEqual(self.reap(t0 + 22)["reaped"], 1)
        self.assert_reaped("已經不在執行")

    def test_stale_heartbeat_is_reaped(self):
        t0 = time.time()
        _heartbeat(self.motion, active=self.job_id, updated=t0 - 120)
        with patch.object(lock_mod, "_pid_alive", return_value=True):
            self.reap(t0)
            self.reap(t0 + 11)
            self.assertEqual(self.reap(t0 + 22)["reaped"], 1)
        self.assert_reaped("沒有更新")

    def test_idle_halted_and_standby_heartbeats_are_not_this_job(self):
        for state in ("idle", "halted", "standby"):
            with self.subTest(state=state):
                if self.result.exists():
                    self.result.unlink()
                done_ini = self.motion / "batch" / "done" / ("%s.ini" % self.job_id)
                if done_ini.exists():
                    done_ini.replace(self.running)
                t0 = time.time()
                _heartbeat(self.motion, state=state, active=None, updated=t0 - 3600)
                with patch.object(lock_mod, "_pid_alive", return_value=True):
                    self.reap(t0)
                    self.reap(t0 + 11)
                    self.assertEqual(self.reap(t0 + 22)["reaped"], 1)
                self.assert_reaped(state)

    def test_heartbeat_on_another_job_is_reaped(self):
        t0 = time.time()
        with patch.object(lock_mod, "_pid_alive", return_value=True):
            for now in (t0, t0 + 11):
                _heartbeat(self.motion, active="wd-002-other-a1", updated=now)
                self.reap(now)
            _heartbeat(self.motion, active="wd-002-other-a1", updated=t0 + 22)
            self.assertEqual(self.reap(t0 + 22)["reaped"], 1)
        self.assert_reaped("不是這段")

    def test_missing_or_half_written_heartbeat_counts_as_no_viewer(self):
        heartbeat = self.motion / "batch" / "viewer.heartbeat.json"
        heartbeat.write_bytes(b'{"schema": 1, "pid": 12')
        t0 = time.time()
        with patch.object(lock_mod, "_pid_alive", return_value=True):
            self.reap(t0)
            self.reap(t0 + 11)
            heartbeat.unlink()
            self.assertEqual(self.reap(t0 + 22)["reaped"], 1)
        self.assert_reaped("沒有有效的 Viewer 心跳")

    def test_live_viewer_recording_this_job_gets_the_recording_timeout(self):
        # A fresh heartbeat from a live pid, recording this very job: a long
        # take is not cut at 600 s, only at recording_job_timeout_seconds.
        t0 = time.time()
        with patch.object(lock_mod, "_pid_alive", return_value=True):
            for offset in (0, 11, 22, 60, 300, 599, 601, 1800, 3599):
                _heartbeat(self.motion, active=self.job_id, updated=t0 + offset)
                counts = self.reap(t0 + offset)
                self.assertEqual(counts["reaped"], 0, offset)
                self.assertTrue(self.running.is_file())
                self.assertFalse(self.result.exists())
            _heartbeat(self.motion, active=self.job_id, updated=t0 + 3601)
            self.assertEqual(self.reap(t0 + 3601)["reaped"], 1)
        self.assert_reaped("3600")

    def test_not_recording_this_job_keeps_the_600_second_timeout(self):
        # Fresh and live but stopping (not recording this job): 600 s.
        t0 = time.time()
        with patch.object(lock_mod, "_pid_alive", return_value=True):
            for offset in (0, 11, 22, 300, 599):
                _heartbeat(self.motion, state="stopping", active=None, updated=t0 + offset)
                self.assertEqual(self.reap(t0 + offset)["reaped"], 0, offset)
            _heartbeat(self.motion, state="stopping", active=None, updated=t0 + 601)
            self.assertEqual(self.reap(t0 + 601)["reaped"], 1)
        self.assert_reaped("600")

    def test_recording_timeout_zero_keeps_600(self):
        limits = dict(LIMITS, recording_job_timeout_seconds=0.0)
        t0 = time.time()
        with patch.object(lock_mod, "_pid_alive", return_value=True):
            for offset in (0, 11, 22, 599):
                _heartbeat(self.motion, active=self.job_id, updated=t0 + offset)
                reap_stale_running(motion_dir=self.motion, limits=limits, now=t0 + offset, log=QUIET)
            _heartbeat(self.motion, active=self.job_id, updated=t0 + 601)
            self.assertEqual(reap_stale_running(motion_dir=self.motion, limits=limits, now=t0 + 601, log=QUIET)["reaped"], 1)
        self.assert_reaped("600")
        self.assertEqual(load_thresholds(ROOT / "thresholds.ini")["watch"]["recording_job_timeout_seconds"], 3600.0)

    def test_stopping_viewer_gets_time_to_finish(self):
        t0 = time.time()
        with patch.object(lock_mod, "_pid_alive", return_value=True):
            for offset in (0, 11, 22, 45):
                _heartbeat(self.motion, state="stopping", active=None, updated=t0 + offset)
                self.assertEqual(self.reap(t0 + offset)["reaped"], 0)
        self.assertTrue(self.running.is_file())

    def test_a_result_already_there_only_moves_the_ini(self):
        t0 = time.time()
        simulated = {"schema": 1, "job_id": self.job_id, "batch_id": "wd", "label": "01-wd", "attempt": 1, "ok": False, "summary": "Viewer 的"}
        self.result.write_text(json.dumps(simulated), encoding="utf-8")
        before = self.result.read_bytes()
        with patch.object(lock_mod, "_pid_alive", return_value=False):
            self.reap(t0)
            self.assertEqual(self.reap(t0 + 11)["moved"], 1)
        self.assertFalse(self.running.exists())
        self.assertEqual(self.result.read_bytes(), before)

    def test_reaped_job_goes_through_the_watcher_and_is_retried_once(self):
        t0 = time.time()
        config = write_fast_config(self.folder)
        with patch.object(lock_mod, "_pid_alive", return_value=False):
            self.reap(t0)
            self.reap(t0 + 11)
            self.reap(t0 + 22)
        counts = watch_batch(motion_dir=self.motion, config_path=config, once=True, log=QUIET)
        self.assertEqual(counts.get("errors"), 0)
        state = load_state(batch_dirs(self.motion), "wd")
        job = state["jobs"][self.job_id]
        self.assertEqual(job["failure_kind"], "viewer_gone")
        self.assertEqual(job["status"], "rerecord_requested")
        retry = state["jobs"][job["next_job_id"]]
        self.assertEqual((retry["attempt"], retry["requested_by"]), (2, "auto-watchdog"))
        self.assertEqual(_queue(self.motion), ["%s.ini" % job["next_job_id"]])
        notify = _notify(self.motion, self.job_id)
        self.assertIn("Viewer 已結束或失聯 [viewer_gone]", notify["summary"])
        self.assertIn("已自動排第 2 次重錄", notify["summary"])

    def test_watch_pass_never_fails_on_a_busy_lock(self):
        dirs = ensure_batch_dirs(self.motion)
        holder = lock_mod.ExclusiveLock(dirs["state"] / "wd.lock")
        holder.acquire()
        try:
            started = time.monotonic()
            counts = reap_stale_running(motion_dir=self.motion, limits=LIMITS, log=QUIET)
            self.assertLess(time.monotonic() - started, 10)
            self.assertEqual(counts["busy"], 1)
        finally:
            holder.release()


class RetryAndBreakerTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self._tmp.name)
        self.motion = self.folder / "motion"
        self.config = write_fast_config(self.folder)

    def tearDown(self):
        self._tmp.cleanup()

    def watch(self, *, auto_retry: bool = True) -> dict:
        counts = watch_batch(motion_dir=self.motion, config_path=self.config, once=True, log=QUIET, auto_retry=auto_retry)
        self.assertEqual(counts.get("errors"), 0)
        return counts

    def state(self, batch_id: str) -> dict:
        return load_state(batch_dirs(self.motion), batch_id)

    def viewer_fail(self, job_id: str, batch_id: str, label: str, kind: str | None, *, attempt: int = 1, cancelled: bool = False) -> None:
        simulate_viewer_failure(
            self.motion, job_id, batch_id, label, attempt=attempt, summary="錄影失敗了。", failure_kind=kind, cancelled=cancelled
        )

    def test_recoverable_first_failure_is_retried_once_then_poisoned(self):
        job_id = _submit(self.folder, self.motion, ["01-min"], "rt")[0]
        self.viewer_fail(job_id, "rt", "01-min", "window_minimized")
        self.watch()
        state = self.state("rt")
        first = state["jobs"][job_id]
        self.assertEqual(first["failure_kind"], "window_minimized")
        self.assertEqual(first["status"], "rerecord_requested")
        second_id = first["next_job_id"]
        self.assertTrue(second_id.endswith("-a2"))
        self.assertEqual(state["auto_retry_count"], {"01-min": 1})
        self.assertEqual(_queue(self.motion), ["%s.ini" % second_id])
        # No live Viewer to hand it to: no start.flag (see StartFlagTest).
        self.assertFalse((self.motion / "batch" / "start.flag").exists())
        self.assertFalse(first.get("auto_retry_start_flag"))
        notify = _notify(self.motion, job_id)
        self.assertEqual(notify["event"], "take_failed")
        self.assertIn("MSFS 視窗縮小 [window_minimized]", notify["summary"])
        self.assertIn("已自動排第 2 次重錄", notify["summary"])
        # Attempt 2 fails again: poisoned, never an attempt 3.
        self.viewer_fail(second_id, "rt", "01-min", "no_frames", attempt=2)
        self.watch()
        state = self.state("rt")
        second = state["jobs"][second_id]
        self.assertEqual((second["status"], second["failure_kind"], second["poisoned"]), ("failed", "no_frames", True))
        self.assertIsNone(second["next_job_id"])
        self.assertEqual(state["poisoned_labels"], ["01-min"])
        self.assertEqual(_queue(self.motion), [])
        self.assertIn("不再自動重錄", _notify(self.motion, second_id)["summary"])
        status = batch_status("rt", motion_dir=self.motion)
        self.assertEqual(status["poisoned_labels"], ["01-min"])
        self.assertEqual(status["consecutive_failures"], 2)
        self.assertFalse(status["halted"])
        latest = {job["label"]: job for job in status["latest"]}
        self.assertTrue(latest["01-min"]["poisoned"])
        self.assertEqual(latest["01-min"]["failure_kind"], "no_frames")
        self.assertEqual(latest["01-min"]["notify_status"], "通知未送達")
        # The batch is complete (its last attempt failed), so batch_complete is waiting too.
        self.assertEqual(status["pending_notify_count"], 3)
        for key in ("ok", "batch_id", "status", "complete", "counts", "latest", "jobs", "state_json"):
            self.assertIn(key, status)

    def test_kinds_that_are_never_retried(self):
        kinds = ["bad_job", "encoder", "unknown", "cancelled", "made_up_kind", None]
        labels = ["%02d-k" % n for n in range(1, len(kinds) + 1)]
        jobs = _submit(self.folder, self.motion, labels, "nr")
        for job_id, label, kind in zip(jobs, labels, kinds):
            self.viewer_fail(job_id, "nr", label, kind, cancelled=kind == "cancelled")
        self.watch()
        state = self.state("nr")
        for job_id, kind in zip(jobs, kinds):
            job = state["jobs"][job_id]
            self.assertEqual(job["status"], "failed", kind)
            self.assertIsNone(job["next_job_id"], kind)
            self.assertEqual(job["failure_kind"], kind, kind)
        self.assertEqual(_queue(self.motion), [])
        self.assertFalse(state.get("auto_retry_count"))

    def test_a_result_without_failure_kind_reads_as_before(self):
        job_id = _submit(self.folder, self.motion, ["01-old"], "old")[0]
        self.viewer_fail(job_id, "old", "01-old", None)
        self.watch()
        job = self.state("old")["jobs"][job_id]
        self.assertEqual((job["status"], job["failure_kind"], job["next_job_id"]), ("failed", None, None))
        # A Viewer before Level 2: the notification says what it always said.
        self.assertEqual(_notify(self.motion, job_id)["summary"], "「01-old」第 1 次錄影失敗：錄影失敗了。")

    def test_no_retry_while_stop_flag_is_there_or_when_turned_off(self):
        jobs = _submit(self.folder, self.motion, ["01-a", "02-b"], "sf")
        (self.motion / "batch" / "stop.flag").write_text("stop\r\n", encoding="utf-8")
        self.viewer_fail(jobs[0], "sf", "01-a", "game_controlled")
        self.watch()
        self.assertEqual(self.state("sf")["jobs"][jobs[0]]["status"], "failed")
        self.assertEqual(_queue(self.motion), ["%s.ini" % jobs[1]])
        self.assertFalse((self.motion / "batch" / "start.flag").exists())
        (self.motion / "batch" / "stop.flag").unlink()
        self.viewer_fail(jobs[1], "sf", "02-b", "game_controlled")
        out = io.StringIO()
        with redirect_stdout(out):
            code = batch_run_main(["--motion-dir", str(self.motion), "--json", "process-once", "--config", str(self.config), "--no-auto-retry"])
        self.assertEqual(code, 0, out.getvalue())
        self.assertEqual(self.state("sf")["jobs"][jobs[1]]["status"], "failed")
        self.assertEqual(_queue(self.motion), [])
        self.assertFalse((self.motion / "batch" / "start.flag").exists())

    def test_three_failures_in_a_row_halt_the_batch(self):
        labels = ["01-a", "02-b", "03-c"]
        jobs = _submit(self.folder, self.motion, labels, "cb")
        for job_id, label in zip(jobs, labels):
            self.viewer_fail(job_id, "cb", label, "no_frames")
        self.watch()
        state = self.state("cb")
        self.assertEqual(state["consecutive_failures"], 3)
        self.assertTrue(state["halted"])
        self.assertEqual(state["halted_reason"], "consecutive_failures")
        flag = self.motion / "batch" / "stop.flag"
        self.assertEqual(flag.read_bytes(), b"stop\r\npython_circuit_breaker\r\n")
        # The first two were retried before the breaker; the third was not.
        self.assertEqual(state["jobs"][jobs[0]]["status"], "rerecord_requested")
        self.assertEqual(state["jobs"][jobs[1]]["status"], "rerecord_requested")
        self.assertEqual(state["jobs"][jobs[2]]["status"], "failed")
        self.assertIsNone(state["jobs"][jobs[2]]["next_job_id"])
        self.assertEqual(len(_queue(self.motion)), 2)
        self.assertIn("批次已熔斷（連續 3 段失敗）", _notify(self.motion, jobs[2])["summary"])
        status = batch_status("cb", motion_dir=self.motion)
        self.assertTrue(status["halted"])
        self.assertTrue(status["stop_flag"])
        self.assertEqual(status["consecutive_failures"], 3)

    def test_msfs_return_kinds_neither_count_nor_poison(self):
        # The Viewer's MsfsReturn backoff after MSFS comes back: it counts
        # these itself (6 times, then halts). Python leaves them alone.
        labels = ["01-a", "02-b", "03-c", "04-d"]
        kinds = ["sim_quit", "game_controlled", "game_controlled", "game_controlled"]
        jobs = _submit(self.folder, self.motion, labels, "mr")
        for job_id, label, kind in zip(jobs, labels, kinds):
            self.viewer_fail(job_id, "mr", label, kind)
        self.watch()
        flag = self.motion / "batch" / "stop.flag"
        state = self.state("mr")
        self.assertFalse(flag.exists())
        self.assertFalse(state.get("halted"))
        self.assertEqual(int(state.get("consecutive_failures") or 0), 0)
        self.assertFalse(state.get("poisoned_labels"))
        # Still the one automatic retry each.
        seconds = [state["jobs"][job_id]["next_job_id"] for job_id in jobs]
        self.assertTrue(all(second and second.endswith("-a2") for second in seconds), seconds)
        self.assertEqual(state["auto_retry_count"], {label: 1 for label in labels})
        # Attempt 2 fails the same way: not poisoned, never an attempt 3.
        for second, label in zip(seconds, labels):
            self.viewer_fail(second, "mr", label, "game_controlled", attempt=2)
        self.watch()
        state = self.state("mr")
        for second in seconds:
            job = state["jobs"][second]
            self.assertEqual((job["status"], job["failure_kind"]), ("failed", "game_controlled"))
            self.assertFalse(job.get("poisoned"))
            self.assertIsNone(job["next_job_id"])
        self.assertIn("不計入熔斷", _notify(self.motion, seconds[0])["summary"])
        self.assertFalse(flag.exists())
        self.assertFalse(state.get("halted"))
        self.assertFalse(state.get("poisoned_labels"))
        self.assertEqual(int(state.get("consecutive_failures") or 0), 0)
        self.assertEqual(_queue(self.motion), [])
        status = batch_status("mr", motion_dir=self.motion)
        self.assertEqual((status["halted"], status["poisoned_labels"], status["consecutive_failures"]), (False, [], 0))

    def test_msfs_return_kinds_do_not_reset_the_count_either(self):
        labels = ["01-a", "02-b", "03-c", "04-d"]
        kinds = ["no_frames", "sim_quit", "no_frames", "no_frames"]
        jobs = _submit(self.folder, self.motion, labels, "mx")
        for job_id, label, kind in zip(jobs, labels, kinds):
            self.viewer_fail(job_id, "mx", label, kind)
        self.watch()
        state = self.state("mx")
        self.assertEqual(state["consecutive_failures"], 3)
        self.assertTrue(state["halted"])
        self.assertEqual((self.motion / "batch" / "stop.flag").read_bytes(), b"stop\r\npython_circuit_breaker\r\n")

    def test_a_cleared_stop_flag_counts_from_nothing_again(self):
        labels = ["01-a", "02-b", "03-c", "04-d"]
        jobs = _submit(self.folder, self.motion, labels, "rc")
        for job_id, label in zip(jobs[:3], labels[:3]):
            self.viewer_fail(job_id, "rc", label, "no_frames")
        self.watch()
        flag = self.motion / "batch" / "stop.flag"
        self.assertTrue(self.state("rc")["halted"])
        flag.unlink()  # a person clears it by hand
        self.viewer_fail(jobs[3], "rc", "04-d", "no_frames")
        self.watch()
        state = self.state("rc")
        self.assertFalse(state["halted"])
        self.assertEqual(state["consecutive_failures"], 1)
        self.assertTrue(state.get("halted_cleared_at"))
        self.assertFalse(flag.exists())
        # Halted no more: retried once like any first attempt.
        self.assertEqual(state["jobs"][jobs[3]]["status"], "rerecord_requested")

    def test_stop_clear_resets_the_breaker(self):
        labels = ["01-a", "02-b", "03-c"]
        jobs = _submit(self.folder, self.motion, labels, "sc")
        for job_id, label in zip(jobs, labels):
            self.viewer_fail(job_id, "sc", label, "no_frames")
        self.watch()
        self.assertTrue(self.state("sc")["halted"])
        out = io.StringIO()
        with redirect_stdout(out):
            code = batch_run_main(["--motion-dir", str(self.motion), "--json", "stop", "--clear"])
        self.assertEqual(code, 0, out.getvalue())
        self.assertEqual(json.loads(out.getvalue())["reset_batches"], ["sc"])
        state = self.state("sc")
        self.assertEqual((state["halted"], state["consecutive_failures"]), (False, 0))
        status = batch_status("sc", motion_dir=self.motion)
        self.assertEqual((status["halted"], status["stop_flag"], status["consecutive_failures"]), (False, False, 0))
        # Cleared again with nothing halted: nothing to reset.
        out = io.StringIO()
        with redirect_stdout(out):
            batch_run_main(["--motion-dir", str(self.motion), "--json", "stop", "--clear"])
        self.assertEqual(json.loads(out.getvalue())["reset_batches"], [])

    def test_no_start_flag_for_a_viewer_in_watch(self):
        job_id = _submit(self.folder, self.motion, ["01-a"], "sb")[0]
        _heartbeat(self.motion, state="standby", active=None)
        self.viewer_fail(job_id, "sb", "01-a", "no_frames")
        with patch.object(lock_mod, "_pid_alive", return_value=True):
            self.watch()
        job = self.state("sb")["jobs"][job_id]
        self.assertEqual(job["status"], "rerecord_requested")
        self.assertFalse(job.get("auto_retry_start_flag"))
        self.assertEqual(_queue(self.motion), ["%s.ini" % job["next_job_id"]])
        self.assertFalse((self.motion / "batch" / "start.flag").exists())

    def test_disk_low_halts_at_once_and_keeps_an_existing_flag(self):
        jobs = _submit(self.folder, self.motion, ["01-a"], "dl")
        flag = self.motion / "batch" / "stop.flag"
        self.viewer_fail(jobs[0], "dl", "01-a", "disk_low")
        self.watch()
        state = self.state("dl")
        self.assertTrue(state["halted"])
        self.assertEqual(state["halted_reason"], "disk_low")
        self.assertEqual(flag.read_bytes(), b"stop\r\npython_circuit_breaker\r\n")
        jobs = _submit(self.folder, self.motion, ["01-a"], "ab")
        flag.write_bytes(b"stop\r\naddon_blocked\r\n")
        self.viewer_fail(jobs[0], "ab", "01-a", "addon_blocked")
        self.watch()
        self.assertTrue(self.state("ab")["halted"])
        self.assertEqual(flag.read_bytes(), b"stop\r\naddon_blocked\r\n")

    def test_cancels_do_not_count_and_an_ok_take_resets(self):
        labels = ["01-a", "02-b", "03-c", "04-d", "05-e"]
        jobs = _submit(self.folder, self.motion, labels, "rs")
        self.viewer_fail(jobs[0], "rs", labels[0], "bad_job")
        self.viewer_fail(jobs[1], "rs", labels[1], "cancelled", cancelled=True)
        self.viewer_fail(jobs[2], "rs", labels[2], "encoder")
        take = write_take(self.motion, "take-20261218-010101")
        simulate_viewer_success(self.motion, jobs[3], take.with_suffix(".json"), "rs", labels[3])
        self.viewer_fail(jobs[4], "rs", labels[4], "bad_job")
        self.watch()
        state = self.state("rs")
        self.assertEqual(state["jobs"][jobs[3]]["status"], "done_analyzed")
        self.assertIsNone(state["jobs"][jobs[3]]["failure_kind"])
        self.assertEqual(state["consecutive_failures"], 1)
        self.assertFalse(state.get("halted"))
        self.assertFalse((self.motion / "batch" / "stop.flag").exists())

    def test_summarize_failed_names_the_kind(self):
        text = summarize_failed({"ok": False, "summary": "視窗不見了", "failure_kind": "window_minimized"}, None)
        self.assertEqual(text, "MSFS 視窗縮小 [window_minimized]：視窗不見了")
        self.assertEqual(summarize_failed({"ok": False, "summary": "視窗不見了"}, None), "視窗不見了")


class StartFlagTest(unittest.TestCase):
    """batch\\start.flag after an automatic retry: only when the Viewer just
    ended its batch (idle) or is between takes (cooldown) and the retry is
    the only job queued; taken back once it is not needed."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self._tmp.name)
        self.motion = self.folder / "motion"
        self.config = write_fast_config(self.folder)
        self.batch = self.motion / "batch"
        self.start = self.batch / "start.flag"

    def tearDown(self):
        self._tmp.cleanup()

    def watch(self, *, alive: bool = True, log=QUIET) -> dict:
        with patch.object(lock_mod, "_pid_alive", return_value=alive):
            counts = watch_batch(motion_dir=self.motion, config_path=self.config, once=True, log=log)
        self.assertEqual(counts.get("errors"), 0)
        return counts

    def state(self, batch_id: str) -> dict:
        return load_state(batch_dirs(self.motion), batch_id)

    def fail(self, job_id: str, batch_id: str, label: str, kind: str, *, attempt: int = 1, cancelled: bool = False) -> None:
        simulate_viewer_failure(self.motion, job_id, batch_id, label, attempt=attempt, summary="錄影失敗了。", failure_kind=kind, cancelled=cancelled)

    def handed_over(self, batch_id: str, viewer_state: str = "cooldown") -> tuple[str, str]:
        """A one-take batch whose take fails while the Viewer is idle or in
        cooldown: retried, and start.flag written. (job_id, retry job_id)"""
        job_id = _submit(self.folder, self.motion, ["01-a"], batch_id)[0]
        self.fail(job_id, batch_id, "01-a", "no_frames")
        _heartbeat(self.motion, state=viewer_state, updated=None if viewer_state == "cooldown" else time.time() - 3600)
        self.watch()
        state = self.state(batch_id)
        job = state["jobs"][job_id]
        retry = job["next_job_id"]
        self.assertEqual(_queue(self.motion), ["%s.ini" % retry])
        self.assertEqual(self.start.read_bytes(), b"batch\r\n")
        self.assertTrue(job["auto_retry_start_flag"])
        self.assertEqual(state["start_flag_job_id"], retry)
        self.assertEqual(state["start_flag_mtime_ns"], self.start.stat().st_mtime_ns)
        return job_id, retry

    def test_the_conditions_one_by_one(self):
        dirs = ensure_batch_dirs(self.motion)
        retry = _submit(self.folder, self.motion, ["01-a"], "cn")[0]  # the only job queued
        with patch.object(lock_mod, "_pid_alive", return_value=True):
            for state in (
                "recording", "standby", "waiting_msfs", "paused_minimized", "paused_locked", "paused_menu", "halted", "starting", "stopping"
            ):
                _heartbeat(self.motion, state=state, active=retry if state == "recording" else None)
                self.assertFalse(request_viewer_batch(dirs, retry), state)
            _heartbeat(self.motion, state="cooldown", updated=time.time() - 120)  # its heartbeat stopped
            self.assertFalse(request_viewer_batch(dirs, retry))
            _heartbeat(self.motion, state="idle", updated=time.time() - 3600)
            (self.batch / "stop.flag").write_text("stop\r\n", encoding="utf-8")
            self.assertFalse(request_viewer_batch(dirs, retry))
            (self.batch / "stop.flag").unlink()
            other = self.batch / "queue" / "cn-001-99-other-a1.ini"
            other.write_text("[job]\n", encoding="utf-8")
            self.assertFalse(request_viewer_batch(dirs, retry))  # another job is queued
            other.unlink()
            self.assertFalse(request_viewer_batch(dirs, "cn-001-01-a-a2"))  # not the job queued
        with patch.object(lock_mod, "_pid_alive", return_value=False):
            self.assertFalse(request_viewer_batch(dirs, retry))  # the Viewer is gone
        self.assertFalse(self.start.exists())
        with patch.object(lock_mod, "_pid_alive", return_value=True):
            # idle: written once and never updated, so an old updated_at is normal.
            self.assertTrue(request_viewer_batch(dirs, retry))
            self.assertEqual(self.start.read_bytes(), b"batch\r\n")
            self.assertEqual(sorted(p.name for p in self.batch.iterdir() if "start" in p.name), ["start.flag"])
            self.start.write_bytes(b"watch\r\n")  # one already there is left as it is
            self.assertFalse(request_viewer_batch(dirs, retry))
            self.assertEqual(self.start.read_bytes(), b"watch\r\n")
            self.start.unlink()
            _heartbeat(self.motion, state="cooldown")
            self.assertTrue(request_viewer_batch(dirs, retry))
            (self.batch / "viewer.heartbeat.json").unlink()
            self.start.unlink()
            self.assertFalse(request_viewer_batch(dirs, retry))  # no heartbeat at all

    def test_no_start_flag_while_the_viewer_records_other_takes(self):
        jobs = _submit(self.folder, self.motion, ["01-a", "02-b", "03-c"], "rec")
        self.fail(jobs[0], "rec", "01-a", "window_minimized")
        _claim(self.motion, jobs[1])
        _heartbeat(self.motion, state="recording", active=jobs[1])
        self.watch()
        state = self.state("rec")
        job = state["jobs"][jobs[0]]
        self.assertEqual(job["status"], "rerecord_requested")
        self.assertEqual(_queue(self.motion), sorted(["%s.ini" % job["next_job_id"], "%s.ini" % jobs[2]]))
        self.assertFalse(self.start.exists())
        self.assertFalse(job.get("auto_retry_start_flag"))
        self.assertIsNone(state.get("start_flag_job_id"))

    def test_cooldown_or_idle_with_only_the_retry_queued_hands_it_over(self):
        for number, viewer_state in enumerate(("cooldown", "idle")):
            with self.subTest(state=viewer_state):
                batch_id = "ho%d" % number
                _job_id, retry = self.handed_over(batch_id, viewer_state)
                # Still waiting for the Viewer: a pass leaves it there.
                self.watch()
                self.assertEqual(self.start.read_bytes(), b"batch\r\n")
                # The Viewer takes it and records attempt 2: the flag is gone by then.
                self.start.unlink()
                self.fail(retry, batch_id, "01-a", "no_frames", attempt=2)
                self.watch()
                self.assertEqual(_queue(self.motion), [])
                self.assertIsNone(self.state(batch_id)["start_flag_job_id"])

    def test_idle_with_jobs_a_cancel_left_gets_no_start_flag(self):
        jobs = _submit(self.folder, self.motion, ["01-a", "02-b", "03-c"], "ic")
        self.fail(jobs[0], "ic", "01-a", "no_frames")
        self.fail(jobs[1], "ic", "02-b", "cancelled", cancelled=True)  # the person cancelled
        _heartbeat(self.motion, state="idle", updated=time.time() - 3600)
        self.watch()
        retry = self.state("ic")["jobs"][jobs[0]]["next_job_id"]
        self.assertEqual(_queue(self.motion), sorted(["%s.ini" % retry, "%s.ini" % jobs[2]]))
        self.assertFalse(self.start.exists())

    def test_no_start_flag_when_the_viewer_is_gone(self):
        job_id = _submit(self.folder, self.motion, ["01-a"], "vg")[0]
        self.fail(job_id, "vg", "01-a", "no_frames")
        _heartbeat(self.motion, state="idle", updated=time.time() - 3600)
        self.watch(alive=False)
        self.assertEqual(self.state("vg")["jobs"][job_id]["status"], "rerecord_requested")
        self.assertFalse(self.start.exists())

    def test_taken_back_once_the_retry_has_its_result(self):
        _job_id, retry = self.handed_over("rs")
        # The Viewer took attempt 2 in the same batch (cooldown), so the flag is still there.
        self.fail(retry, "rs", "01-a", "no_frames", attempt=2)
        self.watch()
        self.assertFalse(self.start.exists())
        state = self.state("rs")
        self.assertIsNone(state["start_flag_job_id"])
        self.assertEqual(state["start_flag_release_reason"], "result")

    def test_taken_back_once_the_retry_left_the_queue(self):
        _job_id, retry = self.handed_over("lq")
        _claim(self.motion, retry)
        _heartbeat(self.motion, state="recording", active=retry)
        self.watch()
        self.assertFalse(self.start.exists())
        self.assertEqual(self.state("lq")["start_flag_release_reason"], "left_queue")

    def test_taken_back_when_the_viewer_is_gone_or_stopped(self):
        _job_id, retry = self.handed_over("gone")
        self.watch(alive=False)
        self.assertFalse(self.start.exists())
        self.assertEqual(self.state("gone")["start_flag_release_reason"], "viewer_gone")
        self.assertEqual(_queue(self.motion), ["%s.ini" % retry])
        (self.batch / "queue" / ("%s.ini" % retry)).unlink()
        _job_id, retry = self.handed_over("stopped")
        out = io.StringIO()
        with redirect_stdout(out):
            code = batch_run_main(["--motion-dir", str(self.motion), "--json", "stop"])
        self.assertEqual(code, 0, out.getvalue())
        self.assertEqual(json.loads(out.getvalue())["start_flag_released"], ["stopped"])
        self.assertFalse(self.start.exists())
        self.assertEqual(self.state("stopped")["start_flag_release_reason"], "stop_flag")

    def test_a_watch_or_a_persons_own_start_flag_is_never_taken(self):
        _job_id, retry = self.handed_over("wf")
        written = self.state("wf")["start_flag_mtime_ns"]
        self.start.write_bytes(b"watch\r\n")
        os.utime(self.start, ns=(written, written))  # even with the very same time: it says watch
        self.fail(retry, "wf", "01-a", "no_frames", attempt=2)
        self.watch()
        self.assertEqual(self.start.read_bytes(), b"watch\r\n")
        self.assertIsNone(self.state("wf")["start_flag_job_id"])
        # A later "batch" of a person's own (another write) is not Python's either.
        self.start.unlink()
        _job_id, retry = self.handed_over("pf")
        self.start.unlink()
        time.sleep(0.05)
        self.start.write_bytes(b"batch\r\n")
        os.utime(self.start, ns=(time.time_ns(), time.time_ns() + 5_000_000_000))
        _claim(self.motion, retry)
        self.watch()
        self.assertEqual(self.start.read_bytes(), b"batch\r\n")

    def forget_mtime(self, batch_id: str) -> None:
        """A state that kept no start_flag_mtime_ns (an older one, or a flag
        gone before it could be stamped) while start_flag_job_id is set."""
        dirs = batch_dirs(self.motion)
        state = load_state(dirs, batch_id)
        state["start_flag_mtime_ns"] = None
        save_state(dirs, state)

    def mirai_start_flag(self) -> int:
        """MIRAI (or a person) writes a ``batch`` start.flag of its own."""
        if self.start.exists():
            self.start.unlink()
        time.sleep(0.05)
        self.start.write_bytes(b"batch\r\n")
        return self.start.stat().st_mtime_ns

    def assert_cleared(self, batch_id: str, reason: str) -> None:
        state = self.state(batch_id)
        self.assertIsNone(state["start_flag_job_id"])
        self.assertIsNone(state["start_flag_mtime_ns"])
        self.assertEqual(state["start_flag_release_reason"], reason)
        self.assertTrue(state["start_flag_released_at"])

    def test_no_mtime_kept_never_takes_a_mirai_batch_flag(self):
        # The retry's result comes in; the start.flag there now is MIRAI's.
        _job_id, retry = self.handed_over("nm")
        self.forget_mtime("nm")
        stamp = self.mirai_start_flag()
        self.fail(retry, "nm", "01-a", "no_frames", attempt=2)
        lines: list[str] = []
        self.watch(log=lines.append)
        self.assertEqual(self.start.read_bytes(), b"batch\r\n")
        self.assertEqual(self.start.stat().st_mtime_ns, stamp)
        self.assert_cleared("nm", "result")
        self.assertFalse(any("已收回" in line for line in lines), lines)
        # Cleared: a later pass does not look at it again.
        self.watch()
        self.assertEqual(self.start.read_bytes(), b"batch\r\n")

    def test_no_mtime_kept_never_takes_a_batch_flag_in_the_watchdog_or_on_stop(self):
        # The watchdog's pass (the Viewer is gone) ...
        _job_id, retry = self.handed_over("ng")
        self.forget_mtime("ng")
        stamp = self.mirai_start_flag()
        self.watch(alive=False)
        self.assertEqual(self.start.stat().st_mtime_ns, stamp)
        self.assert_cleared("ng", "viewer_gone")
        self.start.unlink()
        (self.batch / "queue" / ("%s.ini" % retry)).unlink()
        # ... and batch_run.py stop: nothing taken back, nothing said taken back.
        _job_id, retry = self.handed_over("ns")
        self.forget_mtime("ns")
        stamp = self.mirai_start_flag()
        out = io.StringIO()
        with redirect_stdout(out):
            code = batch_run_main(["--motion-dir", str(self.motion), "--json", "stop"])
        self.assertEqual(code, 0, out.getvalue())
        self.assertEqual(json.loads(out.getvalue())["start_flag_released"], [])
        self.assertEqual(self.start.read_bytes(), b"batch\r\n")
        self.assertEqual(self.start.stat().st_mtime_ns, stamp)
        self.assert_cleared("ns", "stop_flag")

    def test_release_takes_back_only_the_very_file_written(self):
        dirs = ensure_batch_dirs(self.motion)
        self.start.write_bytes(b"batch\r\n")
        stamp = self.start.stat().st_mtime_ns
        for written in (None, stamp + 1, stamp - 1):
            with self.subTest(written=written):
                state = {"start_flag_job_id": "x-001-01-a-a2", "start_flag_mtime_ns": written}
                self.assertFalse(batch_mod._release_own_start_flag(dirs, state, "result", QUIET))
                self.assertEqual(self.start.read_bytes(), b"batch\r\n")
                self.assertIsNone(state["start_flag_job_id"])
                self.assertIsNone(state["start_flag_mtime_ns"])
                self.assertEqual(state["start_flag_release_reason"], "result")
        state = {"start_flag_job_id": "x-001-01-a-a2", "start_flag_mtime_ns": stamp}
        self.assertTrue(batch_mod._release_own_start_flag(dirs, state, "result", QUIET))
        self.assertFalse(self.start.exists())
        self.assertIsNone(state["start_flag_job_id"])

    def test_a_start_flag_that_cannot_be_written_loses_nothing(self):
        job_id = _submit(self.folder, self.motion, ["01-a"], "oe")[0]
        self.fail(job_id, "oe", "01-a", "no_frames")
        _heartbeat(self.motion, state="idle", updated=time.time() - 3600)
        real = batch_mod.atomic_write_text

        def locked(path, text, **kwargs):
            if Path(path).name == "start.flag":
                raise PermissionError(13, "locked by another program", str(path))
            return real(path, text, **kwargs)

        lines: list[str] = []
        with patch.object(batch_mod, "atomic_write_text", locked):
            self.watch(log=lines.append)
        state = self.state("oe")
        job = state["jobs"][job_id]
        self.assertEqual(job["status"], "rerecord_requested")
        self.assertTrue(job["auto_retry_job_id"])
        self.assertEqual(job["auto_retry_job_id"], job["next_job_id"])
        self.assertFalse(job.get("auto_retry_start_flag"))
        self.assertEqual(state["auto_retry_count"], {"01-a": 1})
        self.assertIsNone(state.get("start_flag_job_id"))
        self.assertTrue(job["processed_result"])
        self.assertEqual(_queue(self.motion), ["%s.ini" % job["next_job_id"]])
        self.assertFalse(self.start.exists())
        self.assertIn("已自動排第 2 次重錄", _notify(self.motion, job_id)["summary"])
        self.assertTrue(any("start.flag 沒寫成" in line for line in lines), lines)


def _alert(folder: Path, name: str, payload) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / name
    if isinstance(payload, (bytes, str)):
        path.write_bytes(payload if isinstance(payload, bytes) else payload.encode("utf-8"))
    else:
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    return path


class AlertsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self._tmp.name)
        self.motion = self.folder / "motion"
        self.jobs = _submit(self.folder, self.motion, ["01-a", "02-b"], "batch-al")
        self.dirs = ensure_batch_dirs(self.motion)
        self.alerts = self.motion / "batch" / "alerts"
        self.outbox = self.motion / "batch" / "mirai" / "outbox"

    def tearDown(self):
        self._tmp.cleanup()

    def alert(self, seq: int, kind: str, *, job: str | None, batch: str | None = "batch-al", failure_kind=None, message: str = "") -> str:
        alert_id = "alert-20261218-064000-%03d" % seq
        _alert(
            self.alerts,
            "20261218-064000-%03d-%s.alert.json" % (seq, kind),
            {
                "schema": 1,
                "alert_id": alert_id,
                "kind": kind,
                "failure_kind": failure_kind,
                "batch_id": batch,
                "job_id": job,
                "message": message,
                "created_at": "2026-12-18T06:40:00+08:00",
            },
        )
        return alert_id

    def assert_cam_notify_takes(self, path: Path) -> dict:
        """Every check HOMEAI cam-notify.js normalizeNotification makes."""
        self.assertRegex(path.name, NOTIFY_RE)
        self.assertLessEqual(path.stat().st_size, 256 * 1024)
        raw = path.read_bytes()
        self.assertFalse(raw.startswith(b"\xef\xbb\xbf"))
        data = json.loads(raw.decode("utf-8"))
        self.assertIs(type(data["schema"]), int)
        self.assertEqual(data["schema"], 1)
        self.assertIn(data["event"], EVENTS)
        self.assertIn(data["verdict"], VERDICTS)
        self.assertRegex(data["notification_id"], ID_RE)
        self.assertNotIn("..", data["notification_id"])
        if data["event"] == "batch_complete":
            self.assertIsNone(data["job_id"])
            self.assertIsNone(data["summary_md"])
        else:
            self.assertRegex(data["job_id"], JOB_RE)
            self.assertNotIn("..", data["job_id"])
            self.assertIs(type(data["attempt"]), int)
            self.assertTrue(0 < data["attempt"] < 1000)
            self.assertTrue(data["label"])
        self.assertIsNone(data["contact_jpg"])
        self.assertIs(data["notified"], False)
        self.assertTrue(data["summary"])
        self.assertLessEqual(len(data["batch_id"]), 160)
        self.assertEqual(data["source"], "viewer_alert")
        return data

    def test_alerts_become_outbox_notifications_and_move_to_processed(self):
        minimized = "MSFS 的視窗被最小化或隱藏了，已暫停批次。請還原 MSFS 視窗，還原 2 秒後自動續錄。"
        self.alert(1, "paused_minimized", job=self.jobs[0], failure_kind="window_minimized", message=minimized)
        self.alert(2, "waiting_msfs", job=self.jobs[0], failure_kind="sim_quit", message="MSFS 關掉了，等它回來。")
        self.alert(3, "resumed", job=self.jobs[0], message="MSFS 已回來，繼續錄。")
        self.alert(4, "halted", job=None, failure_kind="disk_low", message="磁碟剩不到 15 GiB，已停止批次。")
        self.alert(5, "usercfg_missing", job=None, batch=None, message="找不到 UserCfg.opt，無法確認畫格生成。")
        self.alert(6, "batch_stopped", job=self.jobs[1], message="無人值守批次結束，有失敗。")
        _alert(self.alerts, "20261218-064000-007-paused_locked.alert.json.tmp", b"{")
        counts = ingest_alerts(self.dirs, log=QUIET)
        self.assertEqual(counts["notified"], 6)
        got = {}
        for seq in range(1, 7):
            path = self.outbox / ("alert-20261218-064000-%03d.notify.json" % seq)
            got[seq] = self.assert_cam_notify_takes(path)
            self.assertEqual(got[seq]["notification_id"], "notify-alert-20261218-064000-%03d" % seq)
        # Every alert is a system alert: batch_complete, no job_id, so
        # cam-notify.js never files it as the job's own message.
        for seq in range(1, 7):
            self.assertEqual(
                (got[seq]["event"], got[seq]["job_id"], got[seq]["label"], got[seq]["attempt"]), ("batch_complete", None, None, None), seq
            )
        self.assertEqual((got[1]["verdict"], got[1]["alert_job_id"], got[1]["alert_job_label"]), ("WARN", self.jobs[0], "01-a"))
        self.assertEqual(
            got[1]["summary"], "【MSFS 視窗縮小暫停】「01-a」job %s：%s（MSFS 視窗縮小 [window_minimized]）" % (self.jobs[0], minimized)
        )
        self.assertEqual(got[1]["failure_kind"], "window_minimized")
        self.assertEqual(got[2]["verdict"], "WARN")
        self.assertTrue(got[2]["summary"].startswith("【等待 MSFS 回來】「01-a」job %s：MSFS 關掉了，等它回來。" % self.jobs[0]))
        self.assertEqual((got[3]["verdict"], got[3]["alert_job_id"]), ("PASS", self.jobs[0]))
        self.assertEqual(got[3]["summary"], "【已恢復續錄】「01-a」job %s：MSFS 已回來，繼續錄。" % self.jobs[0])
        self.assertEqual((got[4]["verdict"], got[4]["batch_id"], got[4]["alert_job_id"]), ("FAIL", "batch-al", None))
        self.assertTrue(got[4]["summary"].startswith("【批次已熔斷】磁碟剩不到 15 GiB"))
        self.assertEqual((got[5]["verdict"], got[5]["batch_id"]), ("WARN", "system-alert"))
        self.assertTrue(got[5]["summary"].startswith("【未找到 UserCfg.opt】"))
        self.assertEqual((got[6]["verdict"], got[6]["alert_job_id"]), ("FAIL", self.jobs[1]))
        self.assertEqual(got[6]["summary"], "【批次已停止】「02-b」job %s：無人值守批次結束，有失敗。" % self.jobs[1])
        # The jobs' own notification status is not the alerts'.
        status = batch_status("batch-al", motion_dir=self.motion)
        self.assertEqual({job["label"]: job["notify_status"] for job in status["latest"]}, {"01-a": "未產生通知", "02-b": "未產生通知"})
        self.assertEqual(status["notifications"]["alerts"], {"total": 5, "delivered": 0, "pending": 5})
        self.assertEqual(status["notifications"]["jobs"], {"total": 0, "delivered": 0, "pending": 0})
        processed = sorted(p.name for p in (self.alerts / "processed").glob("*.alert.json"))
        self.assertEqual(len(processed), 6)
        self.assertEqual(sorted(p.name for p in self.alerts.glob("*.alert.json")), [])
        self.assertTrue((self.alerts / "20261218-064000-007-paused_locked.alert.json.tmp").is_file())
        self.assertEqual(list_pending(self.motion)["count"], 6)

    def test_bad_alerts_are_skipped_then_set_aside(self):
        _alert(self.alerts, "20261218-064000-001-bad.alert.json", b'{"schema": 1, "alert_id": ')
        _alert(self.alerts, "20261218-064000-002-bad.alert.json", {"schema": 2, "alert_id": "alert-2", "kind": "halted"})
        _alert(self.alerts, "20261218-064000-003-bad.alert.json", {"schema": 1, "alert_id": "../alert-3", "kind": "halted"})
        _alert(self.alerts, "20261218-064000-004-bad.alert.json", b"\xff\xfe\x00not utf-8")
        _alert(self.alerts, "20261218-064000-005-bad.alert.json", [1, 2])
        self.alert(6, "paused_locked", job=self.jobs[0], failure_kind="session_locked", message="Windows 鎖定了。")
        counts = ingest_alerts(self.dirs, log=QUIET)
        self.assertEqual((counts["notified"], counts["skipped"]), (1, 5))
        self.assertEqual(sorted(p.name for p in self.outbox.glob("alert-*.notify.json")), ["alert-20261218-064000-006.notify.json"])
        self.assertEqual(len(list(self.alerts.glob("*.alert.json"))), 5)
        counts = ingest_alerts(self.dirs, log=QUIET, now=time.time() + 61)
        self.assertEqual(counts["rejected"], 5)
        self.assertEqual(len(list((self.alerts / "rejected").glob("*.alert.json"))), 5)
        self.assertEqual(list(self.alerts.glob("*.alert.json")), [])

    def test_an_alert_is_notified_once_and_a_sent_one_stays_sent(self):
        alert_id = self.alert(1, "halted", job=None, batch=self.jobs[0].rsplit("-001-", 1)[0], message="熔斷。")
        ingest_alerts(self.dirs, log=QUIET)
        path = self.outbox / ("%s.notify.json" % alert_id)
        data = json.loads(path.read_text(encoding="utf-8"))
        mark_notified(data["notification_id"], message_id="123456", motion_dir=self.motion)
        # An alert in batch_complete's form is not the batch's completion.
        self.assertFalse(load_state(self.dirs, "batch-al")["complete_notified"])
        processed = self.alerts / "processed" / "20261218-064000-001-halted.alert.json"
        processed.replace(self.alerts / processed.name)
        counts = ingest_alerts(self.dirs, log=QUIET)
        self.assertEqual((counts["notified"], counts["existing"]), (0, 1))
        again = json.loads(path.read_text(encoding="utf-8"))
        self.assertIs(again["notified"], True)
        self.assertEqual(again["channel_message_id"], "123456")
        self.assertTrue(processed.is_file())
        self.assertEqual(list_pending(self.motion)["count"], 0)

    def test_alert_words_without_a_message_or_a_known_job(self):
        self.alert(1, "paused_locked", job=self.jobs[1], failure_kind="session_locked")
        self.alert(2, "waiting_msfs", job="other-001-x-a1", failure_kind="sim_quit", message="等 MSFS。")
        ingest_alerts(self.dirs, log=QUIET)
        first = self.assert_cam_notify_takes(self.outbox / "alert-20261218-064000-001.notify.json")
        self.assertTrue(first["summary"].startswith("【Windows 鎖定暫停】「02-b」job %s：Windows 鎖定中" % self.jobs[1]), first["summary"])
        self.assertIn("[session_locked]", first["summary"])
        second = self.assert_cam_notify_takes(self.outbox / "alert-20261218-064000-002.notify.json")
        self.assertTrue(second["summary"].startswith("【等待 MSFS 回來】job other-001-x-a1：等 MSFS。"), second["summary"])
        self.assertIsNone(second["alert_job_label"])

    def test_the_watcher_takes_alerts_every_pass(self):
        config = write_fast_config(self.folder)
        self.alert(1, "paused_minimized", job=self.jobs[0], failure_kind="window_minimized", message="縮小了。")
        counts = watch_batch(motion_dir=self.motion, config_path=config, once=True, log=QUIET)
        self.assertEqual(counts["alerts"], 1)
        self.assertTrue((self.outbox / "alert-20261218-064000-001.notify.json").is_file())


class WorldOffsetTest(unittest.TestCase):
    def setUp(self):
        self.th = load_thresholds(ROOT / "thresholds.ini")

    def metrics(self, world_off):
        return {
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
            "max_world_off_m": world_off,
        }

    def test_thresholds(self):
        self.assertEqual((self.th["motion"]["world_off_warn_m"], self.th["motion"]["world_off_fail_m"]), (2.0, 20.0))
        self.assertEqual(judge(self.metrics(None), self.th)["verdict"], "PASS")
        self.assertEqual(judge(self.metrics(1.9), self.th)["verdict"], "PASS")
        warn = judge(self.metrics(2.5), self.th)
        self.assertEqual(warn["verdict"], "WARN")
        self.assertTrue(any("飛機機位與當初取景偏移 2.5 公尺" in r for r in warn["reasons"]))
        fail = judge(self.metrics(25.0), self.th)
        self.assertEqual(fail["verdict"], "FAIL")
        self.assertIn("飛機機位與當初取景偏移 25.0 公尺，可能在不同停機坪或航向，不要拿這段合成", fail["summary"])
        off = {**self.th, "motion": {"world_off_warn_m": 0, "world_off_fail_m": 0}}
        self.assertEqual(judge(self.metrics(500.0), off)["verdict"], "PASS")
        warn_only = {**self.th, "motion": {"world_off_warn_m": 2.0, "world_off_fail_m": 0}}
        self.assertEqual(judge(self.metrics(500.0), warn_only)["verdict"], "WARN")

    def test_world_offsets_from_the_take(self):
        self.assertEqual(
            world_offsets({"marks": {"start_world_off_m": 0.5, "end_world_off_m": 30.25}}),
            {"start_world_off_m": 0.5, "end_world_off_m": 30.25, "max_world_off_m": 30.25},
        )
        self.assertEqual(
            world_offsets({"marks": {"start_world_off_m": None, "end_world_off_m": 3}}),
            {"start_world_off_m": None, "end_world_off_m": 3.0, "max_world_off_m": 3.0},
        )
        for info in ({}, {"marks": None}, {"marks": {"start_world_off_m": True, "end_world_off_m": "4"}}):
            self.assertEqual(world_offsets(info), {"start_world_off_m": None, "end_world_off_m": None, "max_world_off_m": None})

    def test_report_says_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = write_take(Path(tmp), "take-20261218-020202")
            info = json.loads(base.with_suffix(".json").read_text(encoding="utf-8"))
            info["marks"] = {"start_world_off_m": 0.0123, "end_world_off_m": 24.5}
            base.with_suffix(".json").write_text(json.dumps(info), encoding="utf-8")
            result = analyze_take(base.with_suffix(".json"), config_path=ROOT / "thresholds.ini")
            report = json.loads(Path(result["report_json"]).read_text(encoding="utf-8"))
            metrics = report["metrics"]
            self.assertEqual((metrics["start_world_off_m"], metrics["end_world_off_m"], metrics["max_world_off_m"]), (0.0123, 24.5, 24.5))
            self.assertEqual(report["verdict"], "FAIL")
            self.assertTrue(any("不要拿這段合成" in reason for reason in report["reasons"]))
            self.assertIn("飛機機位與取景偏移", Path(result["report_md"]).read_text(encoding="utf-8"))


class SummaryNotifyTest(unittest.TestCase):
    def test_table_says_which_notifications_were_sent(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            motion = folder / "motion"
            config = write_fast_config(folder)
            jobs = _submit(folder, motion, ["01-a", "02-b", "03-c"], "sn")
            simulate_viewer_failure(motion, jobs[0], "sn", "01-a", summary="壞了。", failure_kind="bad_job")
            simulate_viewer_failure(motion, jobs[1], "sn", "02-b", summary="又壞了。", failure_kind="encoder")
            watch_batch(motion_dir=motion, config_path=config, once=True, log=QUIET)
            summary = summarize_batch("sn", motion_dir=motion)
            rows = {row["label"]: row for row in summary["rows"]}
            self.assertEqual(
                [rows[label]["notify_status"] for label in ("01-a", "02-b", "03-c")], ["通知未送達", "通知未送達", "未產生通知"]
            )
            self.assertEqual(rows["01-a"]["failure_kind"], "bad_job")
            self.assertTrue(rows["01-a"]["reason"].startswith("工作檔有誤 [bad_job]："))
            none = {"total": 0, "delivered": 0, "pending": 0}
            self.assertEqual(
                summary["notifications"],
                {"total": 2, "delivered": 0, "pending": 2, "jobs": {"total": 2, "delivered": 0, "pending": 2}, "batch": none, "alerts": none},
            )
            md_path = Path(summary["summary_md"])
            md = md_path.read_text(encoding="utf-8")
            self.assertIn("通知狀態", md)
            self.assertIn("通知未送達（2 則待 MIRAI 上線補送）：工作通知 2 則（已送達 0、待送 2）；批次完成通知 0 則；系統告警 0 則", md)
            # MIRAI sends the first: the table follows.
            mark_notified("notify-take_failed-%s" % jobs[0], message_id="42", motion_dir=motion)
            data = json.loads(Path(summary["summary_json"]).read_text(encoding="utf-8"))
            rows = {row["label"]: row for row in data["rows"]}
            self.assertEqual(rows["01-a"]["notify_status"], "已送達")
            self.assertEqual(rows["02-b"]["notify_status"], "通知未送達")
            self.assertEqual(
                data["notifications"],
                {"total": 2, "delivered": 1, "pending": 1, "jobs": {"total": 2, "delivered": 1, "pending": 1}, "batch": none, "alerts": none},
            )
            md = md_path.read_text(encoding="utf-8")
            self.assertIn("通知未送達（1 則待 MIRAI 上線補送）", md)
            line = next(text for text in md.splitlines() if "01-a" in text)
            self.assertTrue(line.rstrip().endswith("| 已送達 |"), line)
            status = batch_status("sn", motion_dir=motion)
            self.assertEqual({job["label"]: job["notify_status"] for job in status["latest"]}, {"01-a": "已送達", "02-b": "通知未送達", "03-c": "未產生通知"})
            self.assertEqual(status["pending_notify_count"], 1)


class SummaryEveryAttemptTest(unittest.TestCase):
    def test_label_status_from_the_jobs_or_from_the_outbox_label(self):
        index = {
            "by_job": {"b-001-01-a-a1": {"a1.notify.json": False}, "b-001-01-a-a2": {"a2.notify.json": True}},
            "by_label": {("b", "01-a"): {"a2.notify.json": True, "old.notify.json": False}},
        }
        # Every job_id of the label: attempt 1 still waits.
        self.assertEqual(notify_status_of_label(index, None, "01-a", ["b-001-01-a-a1", "b-001-01-a-a2"]), "通知未送達")
        # The outbox's own batch + label finds the one no job_id named.
        self.assertEqual(notify_status_of_label(index, "b", "01-a", ["b-001-01-a-a2"]), "通知未送達")
        self.assertEqual(notify_status_of_label(index, None, "01-a", ["b-001-01-a-a2"]), "已送達")
        self.assertEqual(notify_status_of_label(index, "b", "02-b", []), "未產生通知")
        self.assertEqual(notify_status_of_label(index, "other", "01-a", []), "未產生通知")

    def test_rows_cover_every_attempt_and_leave_alerts_out(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            motion = folder / "motion"
            config = write_fast_config(folder)
            jobs = _submit(folder, motion, ["01-a", "02-b"], "ea")
            simulate_viewer_failure(motion, jobs[0], "ea", "01-a", summary="縮小了。", failure_kind="window_minimized")
            watch_batch(motion_dir=motion, config_path=config, once=True, log=QUIET)
            second = load_state(batch_dirs(motion), "ea")["jobs"][jobs[0]]["next_job_id"]
            take = write_take(motion, "take-20261218-030303")
            simulate_viewer_success(motion, second, take.with_suffix(".json"), "ea", "01-a", attempt=2)
            _alert(
                motion / "batch" / "alerts",
                "20261218-070000-001-paused_minimized.alert.json",
                {"schema": 1, "alert_id": "alert-ea-1", "kind": "paused_minimized", "failure_kind": "window_minimized",
                 "batch_id": "ea", "job_id": jobs[1], "message": "縮小了。", "created_at": "2026-12-18T07:00:00+08:00"},
            )
            watch_batch(motion_dir=motion, config_path=config, once=True, log=QUIET)
            # Attempt 2 is sent, attempt 1 is not yet: the label still waits.
            mark_notified("notify-take_ready-%s" % second, message_id="7", motion_dir=motion)
            summary = summarize_batch("ea", motion_dir=motion)
            rows = {row["label"]: row for row in summary["rows"]}
            self.assertEqual((rows["01-a"]["job_id"], rows["01-a"]["notify_status"]), (second, "通知未送達"))
            # The alert about 02-b is not 02-b's own notification.
            self.assertEqual(rows["02-b"]["notify_status"], "未產生通知")
            stats = summary["notifications"]
            self.assertEqual(stats["jobs"], {"total": 2, "delivered": 1, "pending": 1})
            self.assertEqual(stats["alerts"], {"total": 1, "delivered": 0, "pending": 1})
            self.assertEqual((stats["total"], stats["pending"]), (3, 2))
            md = Path(summary["summary_md"]).read_text(encoding="utf-8")
            self.assertIn("工作通知 2 則（已送達 1、待送 1）；批次完成通知 0 則；系統告警 1 則（已送達 0、待送 1）", md)
            status = batch_status("ea", motion_dir=motion)
            latest = {job["label"]: job["notify_status"] for job in status["latest"]}
            self.assertEqual(latest, {"01-a": "通知未送達", "02-b": "未產生通知"})
            # Attempt 1 sent too: the whole label is sent; the table follows.
            mark_notified("notify-take_failed-%s" % jobs[0], message_id="8", motion_dir=motion)
            data = json.loads(Path(summary["summary_json"]).read_text(encoding="utf-8"))
            rows = {row["label"]: row for row in data["rows"]}
            self.assertEqual(rows["01-a"]["notify_status"], "已送達")
            self.assertEqual(data["notifications"]["jobs"], {"total": 2, "delivered": 2, "pending": 0})
            self.assertEqual(data["counts"]["notify_pending"], 0)
            self.assertEqual(batch_status("ea", motion_dir=motion)["latest"][0]["notify_status"], "已送達")


def _ini_bytes(text: str, encoding: str) -> bytes:
    text = text.replace("\n", "\r\n")
    if encoding == "utf-16-le-bom":
        return b"\xff\xfe" + text.encode("utf-16-le")
    return text.encode(encoding)


class OutputDirTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self._tmp.name)
        self.ini = self.folder / "appdata" / "Polaris Cam" / "polaris-cam.ini"
        self.ini.parent.mkdir(parents=True)
        env = {key: value for key, value in os.environ.items() if key != "POLARIS_CAM_SETTINGS"}
        env["APPDATA"] = str(self.folder / "appdata")
        env["LOCALAPPDATA"] = str(self.folder / "local")
        self._env = patch.dict(os.environ, env, clear=True)
        self._env.start()

    def tearDown(self):
        self._env.stop()
        self._tmp.cleanup()

    def write(self, text: str, encoding: str) -> tuple[str, float]:
        self.ini.write_bytes(_ini_bytes(text, encoding))
        old = time.time() - 3600
        os.utime(self.ini, (old, old))
        return hashlib.sha256(self.ini.read_bytes()).hexdigest(), self.ini.stat().st_mtime

    def assert_untouched(self, before: tuple[str, float]) -> None:
        self.assertEqual((hashlib.sha256(self.ini.read_bytes()).hexdigest(), self.ini.stat().st_mtime), before)

    def test_output_dir_in_each_encoding_and_never_written(self):
        default = self.folder / "local" / "Polaris Cam" / "motion"
        for encoding in ("utf-16-le-bom", "utf-8", "utf-8-sig", "cp950"):
            with self.subTest(encoding=encoding):
                wanted = self.folder / ("錄影輸出-%s" % encoding.replace("-", ""))
                before = self.write("[window]\nx=1\n[motion]\nseconds=6\noutput_dir=%s\\\n" % wanted, encoding)
                self.assertEqual(default_motion_dir(), wanted)
                self.assertEqual(resolve_motion_dir(None), wanted)
                self.assertEqual(batch_dirs(None)["root"], wanted / "batch")
                self.assert_untouched(before)
        before = self.write("[motion]\noutput_dir=\n", "utf-8")
        self.assertEqual(default_motion_dir(), default)
        self.assert_untouched(before)

    def test_unusable_output_dir_falls_back_to_the_default(self):
        default = self.folder / "local" / "Polaris Cam" / "motion"
        for value in ("relative\\motion", "\\\\server\\share\\motion", "C:\\", "C:\\a\\..\\b", "C:\\a|b", "C:\\" + "x" * 200):
            with self.subTest(value=value):
                before = self.write("[motion]\noutput_dir=%s\n" % value, "utf-8")
                self.assertEqual(default_motion_dir(), default)
                self.assert_untouched(before)
        self.ini.unlink()
        self.assertEqual(default_motion_dir(), default)
        self.assertFalse(self.ini.exists())

    def test_settings_folder_wins_and_the_tools_follow(self):
        wanted = self.folder / "PolarisCamMotion"
        before = self.write("[motion]\noutput_dir=%s\n" % wanted, "utf-16-le-bom")
        out = io.StringIO()
        with redirect_stdout(out):
            code = batch_run_main(["--json", "stop"])
        self.assertEqual(code, 0, out.getvalue())
        self.assertTrue((wanted / "batch" / "stop.flag").is_file())
        self.assert_untouched(before)
        with patch.dict(os.environ, {"POLARIS_CAM_SETTINGS": str(self.folder / "settings") + "\\"}):
            self.assertEqual(default_motion_dir(), self.folder / "settings" / "motion")

    def test_output_dir_rules(self):
        self.assertEqual(output_dir_folder("E:/PolarisCamMotion/"), (Path("E:\\PolarisCamMotion"), ""))
        self.assertEqual(output_dir_folder("  "), (None, ""))
        for bad in ("E:\\", "PolarisCamMotion", "\\\\nas\\cam", "E:\\a\\\\b", "E:\\a:b", "E:\\a*b"):
            folder, why = output_dir_folder(bad)
            self.assertIsNone(folder, bad)
            self.assertTrue(why, bad)


if __name__ == "__main__":
    unittest.main()
