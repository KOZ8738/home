# Batch submit, watch, INI safety, and Viewer result processing.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from batch_run import main as batch_main
from cam_analysis.batch import BatchError, submit_batch, watch_batch
from batch_fixtures import (
    simulate_viewer_failure,
    simulate_viewer_success,
    write_batch_list,
    write_fast_config,
    write_take,
)


def _digest(path: Path) -> str:
    hasher = hashlib.sha256()
    hasher.update(path.read_bytes())
    return hasher.hexdigest()


class BatchSubmitTest(unittest.TestCase):
    def test_submit_writes_ordered_ini_and_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            listing = write_batch_list(
                motion / "shots.json",
                [
                    {"label": "taxi-straight-01", "motion": {"seconds": 5, "move": [0, 0, 3], "path": "mount"}},
                    {"label": "taxi turn", "motion": {"fps": 30, "height": 1080}},
                ],
                batch_id="batch-20261217-072000",
            )
            result = submit_batch(listing, motion_dir=motion)
            self.assertEqual(result["batch_id"], "batch-20261217-072000")
            self.assertEqual(len(result["jobs"]), 2)
            job1 = result["jobs"][0]["job_id"]
            job2 = result["jobs"][1]["job_id"]
            self.assertEqual(job1, "batch-20261217-072000-001-taxi-straight-01-a1")
            self.assertEqual(job2, "batch-20261217-072000-002-taxi-turn-a1")
            self.assertLess(job1, job2)
            ini = (motion / "batch" / "queue" / ("%s.ini" % job1)).read_text(encoding="utf-8")
            self.assertIn("[job]", ini)
            self.assertIn("skip_confirm_dialog=1", ini)
            self.assertIn("[motion]", ini)
            self.assertIn("seconds=5", ini)
            self.assertIn("move=0,0,3", ini)
            self.assertFalse((motion / "batch" / "queue" / ("%s.ini.tmp" % job1)).exists())
            state = json.loads((motion / "batch" / "state" / "batch-20261217-072000.json").read_text(encoding="utf-8"))
            self.assertEqual(state["jobs"][job1]["status"], "queued")

    def test_rejects_ini_injection_and_bad_ids(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            bad_value = write_batch_list(
                motion / "bad-value.json",
                [{"label": "shot", "motion": {"seconds": "5\n[job]\nid=evil"}}],
                batch_id="batch-safe",
            )
            with self.assertRaises(BatchError):
                submit_batch(bad_value, motion_dir=motion)

            bad_section = write_batch_list(
                motion / "bad-section.json",
                [{"label": "shot", "motion": {"path": "mount\n[hack]"}}],
                batch_id="batch-safe2",
            )
            with self.assertRaises(BatchError):
                submit_batch(bad_section, motion_dir=motion)

            bad_id = write_batch_list(
                motion / "bad-id.json",
                [{"label": "shot", "motion": {"seconds": 5}}],
                batch_id="../escape",
            )
            with self.assertRaises(BatchError):
                submit_batch(bad_id, motion_dir=motion)

            unknown = write_batch_list(
                motion / "unknown.json",
                [{"label": "shot", "motion": {"not_a_key": 1}}],
                batch_id="batch-safe3",
            )
            with self.assertRaises(BatchError):
                submit_batch(unknown, motion_dir=motion)

            self.assertEqual(list((motion / "batch" / "queue").glob("*.ini")), [])

    def test_cli_submit_and_stop(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "shot01", "motion": {"camera": 0}}],
                batch_id="batch-cli",
            )
            code = batch_main(["--motion-dir", str(motion), "--json", "submit", "--list", str(listing)])
            self.assertEqual(code, 0)
            self.assertTrue((motion / "batch" / "queue" / "batch-cli-001-shot01-a1.ini").is_file())
            self.assertEqual(batch_main(["stop", "--motion-dir", str(motion), "--json"]), 0)
            self.assertTrue((motion / "batch" / "stop.flag").is_file())
            self.assertEqual(batch_main(["stop", "--clear", "--motion-dir", str(motion), "--json"]), 0)
            self.assertFalse((motion / "batch" / "stop.flag").is_file())


class BatchWatchTest(unittest.TestCase):
    def test_success_result_runs_layer1_and_writes_outbox(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            cfg = write_fast_config(motion)
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "taxi-straight-01", "motion": {"seconds": 4, "fps": 10}}],
                batch_id="batch-ok",
            )
            submitted = submit_batch(listing, motion_dir=motion)
            job_id = submitted["jobs"][0]["job_id"]
            take = write_take(motion, "take-20261217-072001")
            originals = {
                suffix: _digest(take.with_suffix(suffix))
                for suffix in (".json", ".csv", ".mp4")
            }
            simulate_viewer_success(
                motion,
                job_id,
                take.with_suffix(".json"),
                "batch-ok",
                "taxi-straight-01",
            )
            counts = watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
            self.assertEqual(counts.get("errors"), 0)
            self.assertGreaterEqual(counts.get("processed"), 1)
            for suffix, digest in originals.items():
                self.assertEqual(_digest(take.with_suffix(suffix)), digest)
            self.assertTrue((motion / "take-20261217-072001.report.json").is_file())
            self.assertTrue((motion / "take-20261217-072001.report.md").is_file())
            contact = motion / "take-20261217-072001.contact.jpg"
            self.assertTrue(contact.is_file())
            self.assertLess(contact.stat().st_size, 2_000_000)
            notify = json.loads(
                (motion / "batch" / "mirai" / "outbox" / ("%s.notify.json" % job_id)).read_text(encoding="utf-8")
            )
            self.assertEqual(notify["schema"], 1)
            self.assertEqual(notify["event"], "take_ready")
            self.assertEqual(notify["job_id"], job_id)
            self.assertIn(notify["verdict"], {"PASS", "WARN", "FAIL"})
            self.assertTrue(notify["summary"])
            self.assertEqual(notify["contact_jpg"], str(contact.resolve()))
            self.assertFalse(notify["notified"])
            self.assertIsNone(notify["notified_at"])
            complete = motion / "batch" / "mirai" / "outbox" / "batch-batch-ok.complete.notify.json"
            self.assertTrue(complete.is_file())
            complete_payload = json.loads(complete.read_text(encoding="utf-8"))
            self.assertEqual(complete_payload["event"], "batch_complete")
            state = json.loads((motion / "batch" / "state" / "batch-ok.json").read_text(encoding="utf-8"))
            self.assertEqual(state["jobs"][job_id]["status"], "done_analyzed")

            # Second pass must not rewrite notify or crash.
            again = watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
            self.assertEqual(again.get("errors"), 0)
            self.assertGreaterEqual(again.get("skipped"), 1)

    def test_failure_result_writes_take_failed(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            cfg = write_fast_config(motion)
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "refuse-01", "motion": {"seconds": 4}}],
                batch_id="batch-fail",
            )
            submitted = submit_batch(listing, motion_dir=motion)
            job_id = submitted["jobs"][0]["job_id"]
            simulate_viewer_failure(
                motion,
                job_id,
                "batch-fail",
                "refuse-01",
                failed={"reason": "拒絕開始", "chaseplane": True, "chaseplane_seen": True, "camera_addons": "ChasePlane"},
            )
            counts = watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
            self.assertEqual(counts.get("errors"), 0)
            notify = json.loads(
                (motion / "batch" / "mirai" / "outbox" / ("%s.notify.json" % job_id)).read_text(encoding="utf-8")
            )
            self.assertEqual(notify["event"], "take_failed")
            self.assertEqual(notify["verdict"], "FAIL")
            self.assertIn("ChasePlane", notify["summary"])
            self.assertIsNone(notify["contact_jpg"])
            self.assertTrue(notify["failed_json"])
            state = json.loads((motion / "batch" / "state" / "batch-fail.json").read_text(encoding="utf-8"))
            self.assertEqual(state["jobs"][job_id]["status"], "failed")

    def test_broken_and_partial_files_do_not_crash(self):
        with tempfile.TemporaryDirectory() as tmp:
            motion = Path(tmp)
            cfg = write_fast_config(motion)
            done = motion / "batch" / "done"
            done.mkdir(parents=True)
            (done / "broken.result.json").write_text("{not json", encoding="utf-8")
            (done / "empty.result.json").write_text("", encoding="utf-8")
            (done / "partial.result.json").write_text('{"schema": 1, "job_id": "x"', encoding="utf-8")
            listing = write_batch_list(
                motion / "shots.json",
                [{"label": "later", "motion": {"seconds": 4, "fps": 10}}],
                batch_id="batch-mix",
            )
            submitted = submit_batch(listing, motion_dir=motion)
            job_id = submitted["jobs"][0]["job_id"]
            simulate_viewer_failure(motion, job_id, "batch-mix", "later", failed=None, summary="bridge failed")
            counts = watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
            self.assertEqual(counts.get("errors"), 0)
            notify_path = motion / "batch" / "mirai" / "outbox" / ("%s.notify.json" % job_id)
            self.assertTrue(notify_path.is_file())
            code = batch_main(
                ["process-once", "--motion-dir", str(motion), "--config", str(cfg), "--json"]
            )
            self.assertEqual(code, 0)


if __name__ == "__main__":
    unittest.main()
