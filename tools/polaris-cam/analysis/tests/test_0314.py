# 0.3.14: a take Windows' lock or MSFS's pause menu stopped goes back to
# queue\ (the watchdog has nothing to reap, its alert paused_menu), and a 重錄
# from MIRAI (Discord) starts an idle Viewer by itself (batch\start.flag).
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import io
import json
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
from cam_analysis import mirai as mirai_mod  # noqa: E402
from cam_analysis.batch import (  # noqa: E402
    VIEWER_WAITING_STATES,
    batch_dirs,
    ensure_batch_dirs,
    load_state,
    reap_stale_running,
    request_viewer_batch,
    save_state,
    submit_batch,
    viewer_not_on_job,
    watch_batch,
)
from cam_analysis.mirai import AUTO_START_REASONS, decide, ingest_alerts  # noqa: E402
from batch_fixtures import simulate_viewer_failure, write_batch_list, write_fast_config  # noqa: E402
from mirai_bridge import main as mirai_main  # noqa: E402

LIMITS = {"running_grace_seconds": 10.0, "viewer_stale_seconds": 60.0, "running_job_timeout_seconds": 600.0}
QUIET = lambda *_: None  # noqa: E731
MENU_WORDS = "Windows 解鎖後 MSFS 仍停在暫停／ESC 選單，請在 MSFS 按「繼續」回到飛行畫面，回到後會自動從頭續錄這一段。"


def _iso(stamp: float) -> str:
    return datetime.fromtimestamp(stamp).astimezone().isoformat(timespec="seconds")


def _heartbeat(motion: Path, *, state: str, active: str | None = None, updated: float | None = None, kind=None) -> None:
    payload = {
        "schema": 1,
        "pid": 4242,
        "state": state,
        "active_job_id": active,
        "batch_id": None,
        "failure_kind": kind,
        "updated_at": _iso(time.time() if updated is None else updated),
    }
    (motion / "batch" / "viewer.heartbeat.json").write_text(json.dumps(payload), encoding="utf-8")


def _submit(folder: Path, motion: Path, labels: list[str], batch_id: str) -> list[str]:
    listing = write_batch_list(folder / ("%s.json" % batch_id), [{"label": label, "motion": {"seconds": 4}} for label in labels], batch_id=batch_id)
    return [job["job_id"] for job in submit_batch(listing, motion_dir=motion)["jobs"]]


def _queue(motion: Path) -> list[str]:
    return sorted(p.name for p in (motion / "batch" / "queue").glob("*.ini"))


class LockPauseWatchdogTest(unittest.TestCase):
    """The Viewer moves a take the lock or MSFS's menu stopped back to queue\\
    and waits (paused_locked, paused_menu): the watchdog forgets its track,
    writes no viewer_gone, and starts the clock again when it is claimed again."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self._tmp.name)
        self.motion = self.folder / "motion"
        self.job_id = _submit(self.folder, self.motion, ["01-lk"], "lk")[0]
        self.batch = self.motion / "batch"
        self.queued = self.batch / "queue" / ("%s.ini" % self.job_id)
        self.running = self.batch / "running" / ("%s.ini" % self.job_id)
        self.track = self.batch / "pending" / ("%s.running.json" % self.job_id)
        self.result = self.batch / "done" / ("%s.result.json" % self.job_id)

    def tearDown(self):
        self._tmp.cleanup()

    def reap(self, now: float) -> dict:
        with patch.object(lock_mod, "_pid_alive", return_value=True):
            return reap_stale_running(motion_dir=self.motion, limits=LIMITS, now=now, log=QUIET)

    def test_a_job_taken_back_is_never_reaped_and_its_track_is_forgotten(self):
        t0 = time.time()
        body = self.queued.read_bytes()
        self.queued.replace(self.running)  # claimed
        _heartbeat(self.motion, state="recording", active=self.job_id, updated=t0)
        self.assertEqual(self.reap(t0)["waiting"], 1)
        self.assertEqual(self.reap(t0 + 11)["alive"], 1)
        first_seen = json.loads(self.track.read_text(encoding="utf-8"))["first_seen"]
        self.assertEqual(first_seen, t0)
        # Windows locked: the take paused, its .ini moved back, the Viewer waits.
        self.running.replace(self.queued)
        for when, state in ((t0 + 12, "paused_locked"), (t0 + 40, "paused_menu"), (t0 + 7000, "paused_menu")):
            _heartbeat(self.motion, state=state, updated=when, kind="game_controlled" if state == "paused_menu" else "session_locked")
            counts = self.reap(when)
            self.assertEqual(counts["reaped"], 0, state)
            self.assertFalse(self.track.exists(), state)
            self.assertFalse(self.result.exists(), state)
            self.assertEqual(self.queued.read_bytes(), body)
        # MSFS back at its flight view: claimed again, the clock starts again.
        self.queued.replace(self.running)
        _heartbeat(self.motion, state="recording", active=self.job_id, updated=t0 + 7010)
        self.assertEqual(self.reap(t0 + 7010)["waiting"], 1)
        self.assertEqual(json.loads(self.track.read_text(encoding="utf-8"))["first_seen"], t0 + 7010)
        _heartbeat(self.motion, state="recording", active=self.job_id, updated=t0 + 7600)
        self.assertEqual(self.reap(t0 + 7600)["alive"], 1)
        self.assertFalse(self.result.exists())
        self.assertEqual(sorted(p.name for p in (self.batch / "done").iterdir()), [])

    def test_a_job_left_in_running_while_the_viewer_waits_is_not_its(self):
        # Only a running\ file no Viewer works on (the Viewer moved its own back).
        t0 = time.time()
        heartbeat = {"pid": 4242, "state": "paused_menu", "active_job_id": None, "updated_at": _iso(t0)}
        why = viewer_not_on_job(heartbeat, True, self.job_id, t0, 60.0)
        self.assertIn("paused_menu", why)
        self.assertIn("退回 queue", why)
        self.assertEqual(VIEWER_WAITING_STATES, {"waiting_msfs", "paused_minimized", "paused_locked", "paused_menu"})
        self.assertIsNone(viewer_not_on_job(dict(heartbeat, state="recording", active_job_id=self.job_id), True, self.job_id, t0, 60.0))

    def test_no_start_flag_for_a_viewer_paused_at_the_menu(self):
        dirs = ensure_batch_dirs(self.motion)
        _heartbeat(self.motion, state="paused_menu", kind="game_controlled")
        with patch.object(lock_mod, "_pid_alive", return_value=True):
            self.assertFalse(request_viewer_batch(dirs, self.job_id))
        self.assertFalse((self.batch / "start.flag").exists())


class PausedMenuAlertTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self._tmp.name)
        self.motion = self.folder / "motion"
        self.jobs = _submit(self.folder, self.motion, ["01-a"], "batch-pm")
        self.dirs = ensure_batch_dirs(self.motion)
        self.alerts = self.motion / "batch" / "alerts"
        self.outbox = self.motion / "batch" / "mirai" / "outbox"

    def tearDown(self):
        self._tmp.cleanup()

    def alert(self, seq: int, kind: str, message: str, failure_kind=None) -> None:
        self.alerts.mkdir(parents=True, exist_ok=True)
        payload = {
            "schema": 1,
            "alert_id": "alert-20261219-103600-%03d" % seq,
            "kind": kind,
            "failure_kind": failure_kind,
            "batch_id": "batch-pm",
            "job_id": self.jobs[0],
            "message": message,
            "created_at": "2026-12-19T10:36:00+08:00",
        }
        name = "20261219-103600-%03d-%s.alert.json" % (seq, kind)
        (self.alerts / name).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    def notify(self, seq: int) -> dict:
        return json.loads((self.outbox / ("alert-20261219-103600-%03d.notify.json" % seq)).read_text(encoding="utf-8"))

    def test_paused_menu_and_resumed_become_system_alerts(self):
        self.alert(1, "paused_menu", MENU_WORDS, "game_controlled")
        self.alert(2, "paused_menu", "", "game_controlled")
        self.alert(3, "resumed", "MSFS 已回到飛行畫面，批次從頭續錄這一段。")
        self.assertEqual(ingest_alerts(self.dirs, log=QUIET)["notified"], 3)
        first, bare, back = self.notify(1), self.notify(2), self.notify(3)
        self.assertEqual((first["event"], first["job_id"], first["verdict"]), ("batch_complete", None, "WARN"))
        self.assertTrue(first["summary"].startswith("【MSFS 停在選單暫停】「01-a」job %s：%s" % (self.jobs[0], MENU_WORDS)), first["summary"])
        self.assertIn("[game_controlled]", first["summary"])
        self.assertEqual(first["failure_kind"], "game_controlled")
        self.assertIn("請在 MSFS 按「繼續」回到飛行畫面", bare["summary"])
        self.assertEqual(back["verdict"], "PASS")
        self.assertTrue(back["summary"].startswith("【已恢復續錄】"))


class MiraiAutoStartTest(unittest.TestCase):
    """decide(rerecord) from MIRAI: batch\\start.flag (``batch``) when no
    stop.flag, no start.flag and a live Viewer idle or in cooldown."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self._tmp.name)
        self.motion = self.folder / "motion"
        self.config = write_fast_config(self.folder)
        self.batch = self.motion / "batch"
        self.start = self.batch / "start.flag"
        self.stop = self.batch / "stop.flag"
        self.jobs = _submit(self.folder, self.motion, ["01-a", "02-b"], "rr")
        for job_id, label in zip(self.jobs, ("01-a", "02-b")):
            # Neither retried by the watcher nor a halt (bad_job): a result MIRAI decides on.
            simulate_viewer_failure(self.motion, job_id, "rr", label, summary="工作檔有誤。", failure_kind="bad_job")
        watch_batch(motion_dir=self.motion, config_path=self.config, once=True, log=QUIET)
        self.assertEqual(_queue(self.motion), [])
        self.assertFalse(self.start.exists())
        self.assertFalse(self.stop.exists())

    def tearDown(self):
        self._tmp.cleanup()

    def rerecord(self, job_id: str | None = None, *, alive: bool = True, force: bool = False) -> dict:
        with patch.object(lock_mod, "_pid_alive", return_value=alive):
            return decide(job_id or self.jobs[0], "重錄", motion_dir=self.motion, force=force)

    def decision(self, job_id: str | None = None) -> dict:
        path = self.batch / "decisions" / ("%s.decision.json" % (job_id or self.jobs[0]))
        return json.loads(path.read_text(encoding="utf-8"))

    def assert_fields(self, payload: dict, started: bool, reason: str) -> None:
        self.assertIs(payload["auto_started"], started)
        self.assertEqual(payload["auto_start_reason"], reason)
        self.assertIn(reason, AUTO_START_REASONS)
        message = payload["auto_start_message"]
        self.assertTrue(message and "\n" not in message and message.endswith("。"), message)

    def test_an_idle_viewer_is_started(self):
        _heartbeat(self.motion, state="idle", updated=time.time() - 3600)  # idle: written once, never updated
        other = self.batch / "queue" / "other-001-01-x-a1.ini"
        other.write_text("[job]\nid=other-001-01-x-a1\n", encoding="utf-8")  # other jobs may be queued
        payload = self.rerecord()
        self.assertEqual(payload["decision"], "rerecord")
        self.assert_fields(payload, True, "started")
        self.assertEqual(self.start.read_bytes(), b"batch\n")
        self.assertIn("%s.ini" % payload["new_job_id"], _queue(self.motion))
        record = self.decision()
        self.assertEqual((record["auto_started"], record["auto_start_reason"]), (True, "started"))
        self.assertEqual(record["auto_start_message"], payload["auto_start_message"])
        # Not Python's own retry flag: nothing kept to take it back.
        state = load_state(batch_dirs(self.motion), "rr")
        self.assertIsNone(state.get("start_flag_job_id"))
        self.assertIsNone(state.get("start_flag_mtime_ns"))
        self.assertNotIn("start_flag_job_id", json.dumps(record))

    def test_a_viewer_in_cooldown_is_started(self):
        _heartbeat(self.motion, state="cooldown")
        self.assert_fields(self.rerecord(), True, "started")
        self.assertEqual(self.start.read_bytes(), b"batch\n")

    def test_each_reason_for_not_starting(self):
        cases = [
            ("stop_flag", lambda: (_heartbeat(self.motion, state="idle"), self.stop.write_text("consecutive_failures\n", encoding="utf-8")), True),
            ("start_flag_exists", lambda: (_heartbeat(self.motion, state="idle"), self.start.write_bytes(b"watch\r\n")), True),
            ("viewer_busy", lambda: _heartbeat(self.motion, state="recording", active="rr-001-02-b-a1"), True),
            ("viewer_busy", lambda: _heartbeat(self.motion, state="paused_menu", kind="game_controlled"), True),
            ("viewer_busy", lambda: _heartbeat(self.motion, state="halted"), True),
            ("viewer_busy", lambda: _heartbeat(self.motion, state="standby"), True),
            ("viewer_busy", lambda: _heartbeat(self.motion, state="dialog"), True),  # 0.3.14f1: a message box is open
            ("viewer_not_running", lambda: (self.batch / "viewer.heartbeat.json").unlink(missing_ok=True), True),
            ("viewer_not_running", lambda: _heartbeat(self.motion, state="idle"), False),
            ("viewer_not_running", lambda: _heartbeat(self.motion, state="cooldown", updated=time.time() - 120), True),
        ]
        for n, (reason, arrange, alive) in enumerate(cases):
            with self.subTest(case=n, reason=reason):
                for flag in (self.stop, self.start):
                    flag.unlink(missing_ok=True)
                arrange()
                before = self.start.read_bytes() if self.start.exists() else None
                payload = self.rerecord(alive=alive, force=n > 0)
                self.assert_fields(payload, False, reason)
                self.assertEqual(self.start.read_bytes() if self.start.exists() else None, before)
                self.assertIn("%s.ini" % payload["new_job_id"], _queue(self.motion))
                self.assertEqual(self.decision()["auto_start_reason"], reason)
        self.assertIn("沒有在執行", self.rerecord(alive=False, force=True)["auto_start_message"])

    def test_a_start_flag_that_cannot_be_written(self):
        _heartbeat(self.motion, state="idle")
        real = mirai_mod.atomic_write_text

        def locked(path, text, **kwargs):
            if Path(path).name == "start.flag":
                raise PermissionError(13, "locked by another program", str(path))
            return real(path, text, **kwargs)

        with patch.object(mirai_mod, "atomic_write_text", locked):
            payload = self.rerecord()
        self.assert_fields(payload, False, "write_failed")
        self.assertFalse(self.start.exists())
        self.assertIn("%s.ini" % payload["new_job_id"], _queue(self.motion))
        self.assertEqual(self.decision()["auto_start_reason"], "write_failed")

    def test_a_repeated_decide_once_the_viewer_took_it(self):
        _heartbeat(self.motion, state="idle")
        first = self.rerecord()
        self.assert_fields(first, True, "started")
        # The Viewer read start.flag and took the job.
        self.start.unlink()
        (self.batch / "queue" / ("%s.ini" % first["new_job_id"])).replace(self.batch / "running" / ("%s.ini" % first["new_job_id"]))
        again = self.rerecord()
        self.assertTrue(again["idempotent"])
        self.assertEqual(again["new_job_id"], first["new_job_id"])
        self.assert_fields(again, False, "viewer_busy")
        self.assertFalse(self.start.exists())
        self.assertEqual(self.decision()["auto_start_reason"], "started")  # the first decision.json is kept

    def test_the_bridge_says_it(self):
        _heartbeat(self.motion, state="idle")
        out = io.StringIO()
        with redirect_stdout(out), patch.object(lock_mod, "_pid_alive", return_value=True):
            code = mirai_main(["decide", "--job-id", self.jobs[0], "--decision", "rerecord", "--motion-dir", str(self.motion), "--json"])
        payload = json.loads(out.getvalue())
        self.assertEqual(code, 0, payload)
        self.assert_fields(payload, True, "started")
        self.assertEqual(self.start.read_bytes(), b"batch\n")

    def test_python_never_takes_back_the_start_flag_mirai_wrote(self):
        dirs = batch_dirs(self.motion)
        # Python's own automatic retry flag: its job and mtime kept.
        state = load_state(dirs, "rr")
        self.start.write_bytes(b"batch\r\n")
        state["start_flag_job_id"] = "rr-001-02-b-a2"
        state["start_flag_mtime_ns"] = self.start.stat().st_mtime_ns
        save_state(dirs, state)
        self.start.unlink()  # the Viewer read it
        time.sleep(0.05)
        _heartbeat(self.motion, state="idle")
        payload = self.rerecord()
        self.assert_fields(payload, True, "started")
        stamp = self.start.stat().st_mtime_ns
        for reason in ("result", "left_queue", "stop_flag", "viewer_gone"):
            with self.subTest(reason=reason):
                kept = dict(state, start_flag_job_id="rr-001-02-b-a2")
                self.assertFalse(batch_mod._release_own_start_flag(dirs, kept, reason, QUIET))
                self.assertIsNone(kept["start_flag_job_id"])
                kept = dict(state, start_flag_job_id="rr-001-02-b-a2", start_flag_mtime_ns=None)
                self.assertFalse(batch_mod._release_own_start_flag(dirs, kept, reason, QUIET))
        # And whole watcher passes (the retry Python flagged has left the queue):
        # another file than the one Python wrote, then a state that kept no mtime.
        for forget in (False, True):
            if forget:
                kept = load_state(dirs, "rr")
                kept["start_flag_mtime_ns"] = None
                save_state(dirs, kept)
            with patch.object(lock_mod, "_pid_alive", return_value=True):
                counts = watch_batch(motion_dir=self.motion, config_path=self.config, once=True, log=QUIET)
            self.assertEqual(counts.get("errors"), 0)
            self.assertEqual(self.start.read_bytes(), b"batch\n")
            self.assertEqual(self.start.stat().st_mtime_ns, stamp)
        after = load_state(dirs, "rr")
        self.assertIsNone(after["start_flag_job_id"])
        self.assertEqual(after["start_flag_release_reason"], "left_queue")


class ViewerDialogTest(unittest.TestCase):
    """0.3.14f1: no batch runs but a message box of the Viewer's own is open
    (heartbeat ``dialog``; on 12/19 the batch's summary box held a 重錄's
    start.flag for 10 s). The Viewer takes no start.flag until the box is
    closed, so neither MIRAI's 重錄 nor Python's automatic retry writes one,
    and the reason is one HOMEAI already knows (viewer_busy)."""

    setUp = MiraiAutoStartTest.setUp
    tearDown = MiraiAutoStartTest.tearDown
    rerecord = MiraiAutoStartTest.rerecord
    decision = MiraiAutoStartTest.decision
    assert_fields = MiraiAutoStartTest.assert_fields

    def test_a_viewer_with_a_box_open_is_not_handed_anything(self):
        dirs = batch_dirs(self.motion)
        _heartbeat(self.motion, state="dialog")
        with patch.object(lock_mod, "_pid_alive", return_value=True):
            self.assertIsNone(batch_mod.viewer_handing_off(dirs))
            queued = self.batch / "queue" / "rr-001-01-a-a2.ini"
            queued.write_text("[job]\nid=rr-001-01-a-a2\n", encoding="utf-8")  # Python's own retry, the only job queued
            self.assertFalse(request_viewer_batch(dirs, "rr-001-01-a-a2"))
            self.assertFalse(self.start.exists())
            # The box closed: idle again, and the retry is handed over as before.
            _heartbeat(self.motion, state="idle")
            self.assertEqual(batch_mod.viewer_handing_off(dirs), "idle")
            self.assertTrue(request_viewer_batch(dirs, "rr-001-01-a-a2"))
        self.assertTrue(self.start.exists())

    def test_mirai_says_close_the_box_and_starts_once_it_is_closed(self):
        _heartbeat(self.motion, state="dialog", updated=time.time() - 3600)  # written once as the box opened
        first = self.rerecord()
        self.assert_fields(first, False, "viewer_busy")
        self.assertEqual(AUTO_START_REASONS, ("started", "stop_flag", "start_flag_exists", "viewer_busy", "viewer_not_running", "write_failed"))
        message = first["auto_start_message"]
        self.assertIn("開著確認視窗", message)
        self.assertIn("關掉視窗後可再觸發", message)
        self.assertIn("執行批次佇列", message)
        self.assertFalse(self.start.exists())
        self.assertIn("%s.ini" % first["new_job_id"], _queue(self.motion))
        self.assertEqual((self.decision()["auto_started"], self.decision()["auto_start_reason"]), (False, "viewer_busy"))
        # The box closed (idle): the same 重錄 again starts it.
        _heartbeat(self.motion, state="idle")
        again = self.rerecord()
        self.assertTrue(again["idempotent"])
        self.assertEqual(again["new_job_id"], first["new_job_id"])
        self.assert_fields(again, True, "started")
        self.assertEqual(self.start.read_bytes(), b"batch\n")

    def test_no_job_in_running_is_the_viewer_s_while_its_box_is_open(self):
        t0 = time.time()
        heartbeat = {"pid": 4242, "state": "dialog", "active_job_id": None, "updated_at": _iso(t0 - 600)}
        why = viewer_not_on_job(heartbeat, True, self.jobs[0], t0, 60.0)
        self.assertIn("dialog", why)
        self.assertNotIn("沒有更新", why)  # not a stuck Viewer: its heartbeat is written once, as the box opens
        self.assertIn("dialog", batch_mod.VIEWER_IDLE_STATES)
        self.assertNotIn("dialog", batch_mod.VIEWER_HANDOFF_STATES)


if __name__ == "__main__":
    unittest.main()
