# MIRAI bridge: pending outbox, mark-notified, pass/rerecord decisions.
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

from cam_analysis.batch import submit_batch, watch_batch
from mirai_bridge import main as mirai_main
from batch_fixtures import (
    simulate_viewer_failure,
    simulate_viewer_success,
    write_batch_list,
    write_fast_config,
    write_take,
)


def _run(argv: list[str]) -> tuple[int, dict]:
    buf = io.StringIO()
    with redirect_stdout(buf):
        try:
            code = mirai_main(argv)
        except SystemExit as exc:
            code = int(exc.code or 0)
    payload = json.loads(buf.getvalue())
    return code, payload


def _ready_failed_job(motion: Path) -> tuple[str, str, Path]:
    cfg = write_fast_config(motion)
    listing = write_batch_list(
        motion / "shots.json",
        [{"label": "shot-a", "motion": {"seconds": 4, "fps": 10, "move": "0,0,3"}}],
        batch_id="batch-mirai",
    )
    submitted = submit_batch(listing, motion_dir=motion)
    job_id = submitted["jobs"][0]["job_id"]
    simulate_viewer_failure(
        motion,
        job_id,
        "batch-mirai",
        "shot-a",
        failed={"reason": "沒有開始", "chaseplane": True, "chaseplane_seen": True, "camera_addons": "ChasePlane"},
    )
    watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
    return job_id, "batch-mirai", cfg


class MiraiBridgeTest(unittest.TestCase):
    def test_list_pending_and_mark_notified_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            job_id, _batch, _cfg = _ready_failed_job(motion)
            code, pending = _run(["list-pending", "--motion-dir", str(motion), "--json"])
            self.assertEqual(code, 0)
            self.assertTrue(pending["ok"])
            ids = [item["notification_id"] for item in pending["notifications"]]
            self.assertTrue(any(job_id in item for item in ids))
            notify_id = next(item["notification_id"] for item in pending["notifications"] if item.get("job_id") == job_id)
            code, marked = _run(
                [
                    "mark-notified",
                    "--notification-id",
                    notify_id,
                    "--message-id",
                    "discord-1",
                    "--motion-dir",
                    str(motion),
                    "--json",
                ]
            )
            self.assertEqual(code, 0)
            self.assertTrue(marked["ok"])
            self.assertFalse(marked["idempotent"])
            self.assertEqual(marked["notification"]["channel_message_id"], "discord-1")
            code, again = _run(
                ["mark-notified", "--notification-id", notify_id, "--motion-dir", str(motion), "--json"]
            )
            self.assertEqual(code, 0)
            self.assertTrue(again["idempotent"])
            self.assertTrue(again["notification"]["notified"])
            code, leftover = _run(["list-pending", "--motion-dir", str(motion), "--json"])
            leftover_ids = [item["notification_id"] for item in leftover["notifications"]]
            self.assertNotIn(notify_id, leftover_ids)

    def test_batch_status_latest(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            job_id, batch_id, _cfg = _ready_failed_job(motion)
            code, status = _run(["batch-status", "--motion-dir", str(motion), "--json"])
            self.assertEqual(code, 0)
            self.assertEqual(status["batch_id"], batch_id)
            self.assertEqual(status["latest"][0]["job_id"], job_id)
            self.assertEqual(status["latest"][0]["status"], "failed")

    def test_decide_chinese_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            job_id, _batch, _cfg = _ready_failed_job(motion)
            code, payload = _run(
                [
                    "decide",
                    "--job-id",
                    job_id,
                    "--decision",
                    "通過",
                    "--by",
                    "tester",
                    "--note",
                    "ok",
                    "--force",
                    "--motion-dir",
                    str(motion),
                    "--json",
                ]
            )
            self.assertEqual(code, 0)
            self.assertEqual(payload["decision"], "pass")
            decision = json.loads(
                (motion / "batch" / "decisions" / ("%s.decision.json" % job_id)).read_text(encoding="utf-8")
            )
            self.assertEqual(decision["decision"], "pass")
            state = json.loads((motion / "batch" / "state" / "batch-mirai.json").read_text(encoding="utf-8"))
            self.assertEqual(state["jobs"][job_id]["status"], "passed")
            code, again = _run(
                ["decide", "--job-id", job_id, "--decision", "過", "--motion-dir", str(motion), "--json"]
            )
            self.assertEqual(code, 0)
            self.assertTrue(again["idempotent"])

    def test_decide_rerecord_override_and_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            job_id, _batch, _cfg = _ready_failed_job(motion)
            code, payload = _run(
                [
                    "decide",
                    "--job-id",
                    job_id,
                    "--decision",
                    "重錄",
                    "--override",
                    "seconds=6",
                    "--override",
                    "move=0,0,4",
                    "--motion-dir",
                    str(motion),
                    "--json",
                ]
            )
            self.assertEqual(code, 0)
            self.assertEqual(payload["decision"], "rerecord")
            new_id = payload["new_job_id"]
            self.assertTrue(new_id.endswith("-a2"))
            self.assertEqual(payload["attempt"], 2)
            queue_ini = Path(payload["queue_ini"])
            self.assertTrue(queue_ini.is_file())
            text = queue_ini.read_text(encoding="utf-8")
            self.assertIn("attempt=2", text)
            self.assertIn("parent_job_id=%s" % job_id, text)
            self.assertIn("seconds=6", text)
            self.assertIn("move=0,0,4", text)
            self.assertIn("fps=10", text)
            state = json.loads((motion / "batch" / "state" / "batch-mirai.json").read_text(encoding="utf-8"))
            self.assertEqual(state["jobs"][job_id]["status"], "rerecord_requested")
            self.assertEqual(state["jobs"][job_id]["next_job_id"], new_id)
            self.assertEqual(state["jobs"][new_id]["status"], "queued")
            self.assertEqual(state["latest_by_label"]["shot-a"], new_id)

            code, again = _run(
                ["decide", "--job-id", job_id, "--decision", "rerecord", "--motion-dir", str(motion), "--json"]
            )
            self.assertEqual(code, 0)
            self.assertTrue(again["idempotent"])
            self.assertEqual(again["new_job_id"], new_id)
            self.assertTrue(again.get("decision_json"))
            queued = list((motion / "batch" / "queue").glob("*-a2.ini"))
            self.assertEqual(len(queued), 1)

    def test_override_rejects_ini_injection(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            job_id, _batch, _cfg = _ready_failed_job(motion)
            code, payload = _run(
                [
                    "decide",
                    "--job-id",
                    job_id,
                    "--decision",
                    "rerecord",
                    "--override",
                    "seconds=5\n[job]\nid=evil",
                    "--motion-dir",
                    str(motion),
                    "--json",
                ]
            )
            self.assertEqual(code, 1)
            self.assertFalse(payload["ok"])
            self.assertFalse(list((motion / "batch" / "queue").glob("*-a2.ini")))

    def test_success_take_can_be_passed(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            cfg = write_fast_config(motion)
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "ok-shot", "motion": {"seconds": 4, "fps": 10}}],
                batch_id="batch-pass",
            )
            submitted = submit_batch(listing, motion_dir=motion)
            job_id = submitted["jobs"][0]["job_id"]
            take = write_take(motion, "take-20261217-080000")
            simulate_viewer_success(motion, job_id, take.with_suffix(".json"), "batch-pass", "ok-shot")
            watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
            code, payload = _run(
                ["decide", "--job-id", job_id, "--decision", "pass", "--motion-dir", str(motion), "--json"]
            )
            self.assertEqual(code, 0)
            self.assertEqual(payload["decision"], "pass")


if __name__ == "__main__":
    unittest.main()
