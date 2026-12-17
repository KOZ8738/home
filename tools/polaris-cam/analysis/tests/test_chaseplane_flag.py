"""ChasePlane is a take's flag, not its words: failed-*.json's chaseplane is
the Viewer's found() (it blocked the take), chaseplane_seen its seen() (any
trace, a disabled exe.xml leftover too). Only chaseplane: true is a block."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from batch_fixtures import simulate_viewer_failure, write_batch_list, write_fast_config  # noqa: E402
from cam_analysis.batch import chaseplane_blocked, submit_batch, summarize_failed, watch_batch  # noqa: E402
from cam_analysis.smoke import summarize_batch  # noqa: E402

LEFTOVER_WORDS = "ChasePlane（Community\\p42-util-chaseplane、ChasePlaneModule.wasm、exe.xml 已停用）"
FOUND_WORDS = "ChasePlane（Community\\p42-util-chaseplane、ChasePlaneModule.wasm、exe.xml）"
CLOSED = (
    "MSFS 裡的 Polaris Cam 拿不到主畫面鏡頭：the simulator closed the connection\n"
    "（MSFS 和 Polaris Cam 之間的 SimConnect 連線斷了）\n\n診斷：階段 錄影中 12 / 90\n"
    "acquired 0　game_controlled 0　applied_result 0x00000000　exceptions 0　last_exception 0\n"
)
REFUSED = "偵測到 %s。\n\n請在 MSFS 上方 ChasePlane 面板停用鏡頭接管。" % FOUND_WORDS


def leftover_failed() -> dict:
    """What the Viewer writes when a take fails for another reason beside a leftover."""
    return {
        "format": "polaris-cam-motion-failed",
        "ok": False,
        "why": CLOSED,
        "chaseplane": False,
        "chaseplane_seen": True,
        "camera_addons": LEFTOVER_WORDS,
    }


def found_failed() -> dict:
    return {
        "format": "polaris-cam-motion-failed",
        "ok": False,
        "why": REFUSED,
        "chaseplane": True,
        "chaseplane_seen": True,
        "camera_addons": FOUND_WORDS,
    }


def write_json(path: Path, data: dict) -> Path:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


class ChasePlaneFlagTest(unittest.TestCase):
    def test_only_chaseplane_true_is_a_block(self):
        self.assertTrue(chaseplane_blocked(found_failed()))
        self.assertFalse(chaseplane_blocked(leftover_failed()))
        # Files from before chaseplane_seen: camera_addons alone is not a block.
        self.assertFalse(chaseplane_blocked({"camera_addons": "ChasePlane"}))
        self.assertFalse(chaseplane_blocked({"chaseplane_seen": True, "camera_addons": LEFTOVER_WORDS}))
        for value in ("true", 1, "ChasePlane", None):
            self.assertFalse(chaseplane_blocked({"chaseplane": value}), value)
        self.assertFalse(chaseplane_blocked(None))
        self.assertFalse(chaseplane_blocked([]))  # type: ignore[arg-type]

    def test_summarize_failed_does_not_say_a_leftover(self):
        with tempfile.TemporaryDirectory() as tmp:
            failed = write_json(Path(tmp) / "failed-20261217-090000.json", leftover_failed())
            text = summarize_failed({"ok": False, "summary": CLOSED.split("\n\n")[0]}, failed)
            self.assertIn("the simulator closed the connection", text)
            self.assertNotIn("ChasePlane", text)
            self.assertNotIn("camera_addons", text)
            self.assertNotIn("已停用", text)
            # No summary in result.json: failed-*.json's why, still without the leftover.
            text = summarize_failed({"ok": False}, failed)
            self.assertIn("the simulator closed the connection", text)
            self.assertNotIn("已停用", text)

    def test_summarize_failed_says_a_block(self):
        with tempfile.TemporaryDirectory() as tmp:
            failed = write_json(Path(tmp) / "failed-20261217-090100.json", found_failed())
            text = summarize_failed({"ok": False, "summary": "拒絕開始"}, failed)
            self.assertIn("ChasePlane 擋住鏡頭", text)
            self.assertIn("camera_addons：%s" % FOUND_WORDS, text)
            bare = dict(found_failed(), camera_addons="")
            write_json(failed, bare)
            self.assertIn("ChasePlane 擋住鏡頭", summarize_failed({"ok": False, "summary": "拒絕開始"}, failed))

    def _two_failures(self, folder: Path) -> tuple[Path, dict]:
        """A batch of two jobs: one failed beside a leftover (the connection
        closed), one refused because ChasePlane was found."""
        motion = folder / "motion"
        listing = write_batch_list(
            folder / "shots.json",
            [
                {"label": "01-leftover", "motion": {"seconds": 4}},
                {"label": "02-found", "motion": {"seconds": 4}},
            ],
            batch_id="batch-cp",
        )
        submitted = submit_batch(listing, motion_dir=motion)
        jobs = {job["label"]: job["job_id"] for job in submitted["jobs"]}
        simulate_viewer_failure(motion, jobs["01-leftover"], "batch-cp", "01-leftover", summary=CLOSED, failed=leftover_failed())
        simulate_viewer_failure(motion, jobs["02-found"], "batch-cp", "02-found", summary=REFUSED, failed=found_failed())
        return motion, jobs

    def test_notify_and_summary_table(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            motion, jobs = self._two_failures(folder)
            cfg = write_fast_config(folder)
            counts = watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *_: None)
            self.assertEqual(counts.get("errors"), 0)
            outbox = motion / "batch" / "mirai" / "outbox"
            leftover = json.loads((outbox / ("%s.notify.json" % jobs["01-leftover"])).read_text(encoding="utf-8"))
            found = json.loads((outbox / ("%s.notify.json" % jobs["02-found"])).read_text(encoding="utf-8"))
            self.assertEqual((leftover["event"], leftover["verdict"]), ("take_failed", "FAIL"))
            self.assertIn("the simulator closed the connection", leftover["summary"])
            self.assertNotIn("ChasePlane", leftover["summary"])
            self.assertNotIn("已停用", leftover["summary"])
            self.assertEqual((found["event"], found["verdict"]), ("take_failed", "FAIL"))
            self.assertIn("ChasePlane 擋住鏡頭", found["summary"])

            summary = summarize_batch("batch-cp", motion_dir=motion)
            rows = {row["label"]: row for row in summary["rows"]}
            self.assertFalse(rows["01-leftover"]["chaseplane_blocked"])
            self.assertIn("the simulator closed the connection", rows["01-leftover"]["reason"])
            self.assertNotIn("ChasePlane", rows["01-leftover"]["reason"])
            self.assertTrue(rows["02-found"]["chaseplane_blocked"])
            self.assertIn("ChasePlane", rows["02-found"]["reason"])
            for row in rows.values():
                self.assertEqual((row["recorded"], row["verdict"], row["reproduced"]), ("失敗", "FAIL", "失敗未產檔"))
            data = json.loads((motion / "batch" / "reports" / "batch-cp.summary.json").read_text(encoding="utf-8"))
            self.assertEqual(
                {row["label"]: row["chaseplane_blocked"] for row in data["rows"]}, {"01-leftover": False, "02-found": True}
            )
            md = (motion / "batch" / "reports" / "batch-cp.summary.md").read_text(encoding="utf-8")
            line = next(text for text in md.splitlines() if "01-leftover" in text)
            self.assertNotIn("ChasePlane", line)

    def test_a_block_said_in_the_table_when_the_viewer_words_do_not(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            motion = folder / "motion"
            listing = write_batch_list(folder / "shots.json", [{"label": "01-taken", "motion": {"seconds": 4}}], batch_id="batch-cp2")
            job_id = submit_batch(listing, motion_dir=motion)["jobs"][0]["job_id"]
            simulate_viewer_failure(
                motion, job_id, "batch-cp2", "01-taken", summary="錄到一半，鏡頭被另一個外掛拿走了。", failed=found_failed()
            )
            rows = summarize_batch("batch-cp2", motion_dir=motion)["rows"]
            self.assertTrue(rows[0]["chaseplane_blocked"])
            self.assertTrue(rows[0]["reason"].startswith("ChasePlane 擋住鏡頭："))


if __name__ == "__main__":
    unittest.main()
