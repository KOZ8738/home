# Polaris Cam 0.3.12 one-click smoke batch (smoke_batch.py) and the batch summary table.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import io
import json
import os
import stat
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from batch_fixtures import simulate_viewer_failure, simulate_viewer_success, write_fast_config, write_take  # noqa: E402
from batch_run import main as batch_run_main  # noqa: E402
from cam_analysis.batch import BatchError, read_job_ini, validate_motion, watch_batch  # noqa: E402
from cam_analysis.smoke import (  # noqa: E402
    SMOKE_SHOTS,
    decode_ini_bytes,
    export_template,
    init_template,
    reproduction_from_summary,
    reproduction_from_take,
    submit_smoke,
    summarize_batch,
)
from smoke_batch import main as smoke_main  # noqa: E402

LABELS = [label for label, _ in SMOKE_SHOTS]
START = "1.250000,2.500000,-18.000000,-3,-15,0,0.850000000"
END = "-2.000000,3.000000,12.000000,-6,25,0,0.700000000"
TARGET = "0.000000,1.000000,5.000000,0,0,0,0.900000000"
KEYS = [
    "0.000000,2.000000,0.000000,0,0,0,0.900000000",
    "-4.000000,2.500000,6.000000,3,-20,0,0.800000000",
    "-5.000000,3.000000,15.000000,-2,-40,5,0.700000000",
    "2.000000,3.000000,22.000000,0,-60,0,0.700000000",
    "6.000000,2.000000,30.000000,4,-80,-3,0.900000000",
]
DIAGNOSIS = "\n\n診斷：階段 錄影中 12 / 90\n送出 step 40 位置 1, 2, 3"
CLOSED = (
    "MSFS 裡的 Polaris Cam 拿不到主畫面鏡頭：the simulator closed the connection\n"
    "（MSFS 和 Polaris Cam 之間的 SimConnect 連線斷了）" + DIAGNOSIS
)


def ini_text(*, drop: tuple[str, ...] = (), keys: int = 5, extra: dict | None = None) -> str:
    """polaris-cam.ini as the window leaves it after the views are marked."""
    motion = {
        "camera": "0",
        "seconds": "6",
        "path": "curve",
        "usercfg": r"C:\Users\飛行員\AppData\Roaming\Microsoft Flight Simulator 2024\UserCfg.opt",
        "start": START,
        "start_world": "24.123456789,121.234567891,30.5000",
        "end": END,
        "end_world": "24.123456000,121.234567000,31.5000",
        "target": "mark",
        "target_mark": TARGET,
        "target_mark_world": "24.123400000,121.234500000,32.5000",
        "orbit_sweep": "90",
        "orbit_look": "center",
        "curve_look": "target",
    }
    for n in range(keys):
        motion["key%d" % (n + 1)] = KEYS[n]
        motion["key%d_world" % (n + 1)] = "24.12%d,121.23%d,30.0000" % (n, n)
    for key in drop:
        motion.pop(key, None)
    motion.update(extra or {})
    lines = ["[window]", "x=10", "y=20", "", "[motion]"] + ["%s=%s" % item for item in motion.items()] + [""]
    return "\r\n".join(lines)


def write_ini(folder: Path, text: str, encoding: str) -> Path:
    path = folder / "polaris-cam.ini"
    if encoding == "utf-16-le-bom":
        data = b"\xff\xfe" + text.encode("utf-16-le")
    else:
        data = text.encode(encoding)
    path.write_bytes(data)
    return path


def snapshot(path: Path) -> tuple[bytes, int]:
    return path.read_bytes(), path.stat().st_mtime_ns


def run_cli(main, argv: list[str]) -> tuple[int, dict]:
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = main(argv)
    return code, json.loads(out.getvalue())


def queue_files(motion: Path) -> list[Path]:
    folder = motion / "batch" / "queue"
    return sorted(folder.glob("*.ini")) if folder.is_dir() else []


class ReadOnlyIni:
    """The ini made read-only while the test runs: a write would fail loudly."""

    def __init__(self, path: Path):
        self.path = path

    def __enter__(self):
        os.chmod(self.path, stat.S_IREAD)
        return self

    def __exit__(self, *exc):
        os.chmod(self.path, stat.S_IREAD | stat.S_IWRITE)
        return False


class SubmitSmokeTest(unittest.TestCase):
    def check_jobs(self, motion: Path, result: dict, *, seconds: str | None = None, sweep: str | None = None) -> None:
        jobs = result["jobs"]
        self.assertEqual([job["label"] for job in jobs], LABELS)
        files = queue_files(motion)
        self.assertEqual(len(files), 5)
        read = {}
        for job in jobs:
            path = Path(job["queue_ini"])
            raw = path.read_bytes()
            self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), "queue ini is UTF-8 without a BOM")
            self.assertIn(b"\r\n", raw)
            ini = read_job_ini(path)
            self.assertEqual(ini["job"]["skip_confirm_dialog"], "1")
            self.assertEqual(ini["job"]["batch_id"], result["batch_id"])
            self.assertEqual(ini["job"]["label"], job["label"])
            # The 0.3.12 contract, whole: the same check submit and decide make.
            self.assertEqual(validate_motion(ini["motion"]), ini["motion"])
            read[job["label"]] = ini["motion"]
        line = read["01-line"]
        self.assertEqual(line["path"], "marks")
        self.assertEqual((line["start"], line["end"]), (START, END))
        self.assertEqual(line["start_world"], "24.123456789,121.234567891,30.5000")
        self.assertEqual(line["end_world"], "24.123456000,121.234567000,31.5000")
        self.assertNotIn("target_mark", line)
        for label, look in (("02-orbit-frame", "frame"), ("03-orbit-center", "center"), ("04-orbit-fixed", "fixed")):
            orbit = read[label]
            self.assertEqual(
                (orbit["path"], orbit["orbit_from"], orbit["target"], orbit["orbit_look"]), ("orbit", "start", "mark", look)
            )
            self.assertEqual((orbit["start"], orbit["target_mark"]), (START, TARGET))
            self.assertEqual(orbit["target_mark_world"], "24.123400000,121.234500000,32.5000")
            self.assertEqual(orbit["start_world"], "24.123456789,121.234567891,30.5000")
            self.assertNotIn("end", orbit)
            if sweep is None:
                self.assertNotIn("orbit_sweep", orbit)
            else:
                self.assertEqual(orbit["orbit_sweep"], sweep)
        curve = read["05-curve-catmull-keys"]
        self.assertEqual((curve["path"], curve["curve"], curve["curve_look"]), ("curve", "catmull", "keys"))
        self.assertEqual([curve["key%d" % (n + 1)] for n in range(5)], KEYS)
        self.assertEqual(curve["key3_world"], "24.122,121.232,30.0000")
        self.assertNotIn("key6", curve)
        self.assertNotIn("target", curve)
        self.assertNotIn("orbit_sweep", curve)
        for motion_keys in read.values():
            if seconds is None:
                self.assertNotIn("seconds", motion_keys)
            else:
                self.assertEqual(motion_keys["seconds"], seconds)

    def test_reads_utf16_utf8_and_cp950_ini_without_changing_it(self):
        for encoding in ("utf-16-le-bom", "utf-8", "cp950"):
            with self.subTest(encoding=encoding), tempfile.TemporaryDirectory() as tmp:
                folder = Path(tmp)
                ini = write_ini(folder, ini_text(), encoding)
                before = snapshot(ini)
                with ReadOnlyIni(ini):
                    result = submit_smoke(ini_path=ini, motion_dir=folder / "motion", batch_id="smoke-%s" % encoding)
                self.assertEqual(snapshot(ini), before, "polaris-cam.ini bytes and mtime unchanged")
                self.assertEqual(result["keys"], 5)
                self.assertEqual(result["batch_id"], "smoke-%s" % encoding)
                self.check_jobs(folder / "motion", result)

    def test_decodes_what_windows_writes(self):
        text = "[motion]\r\nusercfg=C:\\Users\\飛行員\\UserCfg.opt\r\n"
        self.assertEqual(decode_ini_bytes(b"\xff\xfe" + text.encode("utf-16-le")), (text, "utf-16-le"))
        self.assertEqual(decode_ini_bytes(text.encode("utf-16-le")), (text, "utf-16-le"))
        self.assertEqual(decode_ini_bytes(b"\xef\xbb\xbf" + text.encode("utf-8")), (text, "utf-8-sig"))
        self.assertEqual(decode_ini_bytes(text.encode("utf-8")), (text, "utf-8"))
        self.assertEqual(decode_ini_bytes(text.encode("cp950")), (text, "cp950"))

    def test_cli_submit_with_seconds_and_sweep(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            ini = write_ini(folder, ini_text(), "cp950")
            before = snapshot(ini)
            argv = ["--motion-dir", str(folder / "motion"), "submit", "--ini", str(ini), "--seconds", "7.5"]
            code, payload = run_cli(smoke_main, argv + ["--orbit-sweep", "-180", "--batch-id", "smoke-cli", "--json"])
            self.assertEqual(code, 0, payload)
            self.assertEqual(payload["command"], "submit")
            self.assertTrue(payload["summary_md"].endswith("smoke-cli.summary.md"))
            self.check_jobs(folder / "motion", payload, seconds="7.5", sweep="-180")
            self.assertEqual(snapshot(ini), before)
            # batch_run.py smoke is the same command.
            code, payload = run_cli(
                batch_run_main, ["--motion-dir", str(folder / "motion2"), "--json", "smoke", "--ini", str(ini), "--batch-id", "smoke-run"]
            )
            self.assertEqual(code, 0, payload)
            self.check_jobs(folder / "motion2", payload)

    def test_bad_seconds_or_sweep_queue_nothing(self):
        for option in (["--seconds", "0"], ["--seconds", "abc"], ["--orbit-sweep", "0"], ["--orbit-sweep", "400"], ["--orbit-sweep", "nan"]):
            with self.subTest(option=option), tempfile.TemporaryDirectory() as tmp:
                folder = Path(tmp)
                ini = write_ini(folder, ini_text(), "utf-8")
                code, payload = run_cli(smoke_main, ["--motion-dir", str(folder / "motion"), "submit", "--ini", str(ini), "--json"] + option)
                self.assertEqual(code, 1, payload)
                self.assertFalse(payload["ok"])
                self.assertEqual(queue_files(folder / "motion"), [])

    def test_missing_views_say_what_to_mark_and_queue_nothing(self):
        cases = [
            (ini_text(drop=("target_mark", "target_mark_world")), ["缺目標點（target_mark）", "記下目標點"]),
            (ini_text(drop=("end", "end_world")), ["缺終點（end）", "記下終點"]),
            (ini_text(drop=("start",)), ["缺起點（start）", "記下起點"]),
            (ini_text(keys=2), ["曲線關鍵點只有 2 個（至少要 3 個，還差 1 個）", "加一個曲線關鍵點"]),
            (ini_text(keys=0), ["曲線關鍵點只有 0 個（至少要 3 個，還差 3 個）"]),
            (ini_text(keys=5, drop=("key3", "key3_world")), ["曲線關鍵點跳號：有 key4 但沒有 key3", "清除曲線關鍵點"]),
            (ini_text(keys=3, extra={"key4_world": "24,121,30"}), ["key4_world 沒有 key4"]),
            (ini_text(keys=3, extra={"key2": "1,2,3"}), ["曲線關鍵點 key2 讀不懂"]),
            (ini_text(extra={"start": "1,2,3"}), ["起點（start）讀不懂（要 7 個數字"]),
            (ini_text(drop=("end", "target_mark"), keys=1), ["缺終點（end）", "缺目標點（target_mark）", "曲線關鍵點只有 1 個"]),
        ]
        for n, (text, says) in enumerate(cases):
            with self.subTest(case=n), tempfile.TemporaryDirectory() as tmp:
                folder = Path(tmp)
                ini = write_ini(folder, text, "utf-16-le-bom")
                before = snapshot(ini)
                with self.assertRaises(BatchError) as caught:
                    submit_smoke(ini_path=ini, motion_dir=folder / "motion")
                message = str(caught.exception)
                self.assertIn("請先到 MSFS 補記", message)
                for word in says:
                    self.assertIn(word, message)
                self.assertEqual(queue_files(folder / "motion"), [])
                self.assertFalse(list((folder / "motion" / "batch" / "state").glob("*.json")))
                self.assertEqual(snapshot(ini), before)
                code, payload = run_cli(smoke_main, ["--motion-dir", str(folder / "motion"), "--json", "submit", "--ini", str(ini)])
                self.assertEqual(code, 1)
                self.assertIn(says[0], payload["error"])
                self.assertEqual(queue_files(folder / "motion"), [])

    def test_missing_ini(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            with self.assertRaises(BatchError) as caught:
                submit_smoke(ini_path=folder / "polaris-cam.ini", motion_dir=folder / "motion")
            self.assertIn("找不到 polaris-cam.ini", str(caught.exception))
            self.assertFalse((folder / "polaris-cam.ini").exists())

    def test_template_export_and_submit(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            ini = write_ini(folder, ini_text(keys=4), "utf-16-le-bom")
            before = snapshot(ini)
            template = folder / "views.json"
            with ReadOnlyIni(ini):
                exported = export_template(template, ini_path=ini)
            self.assertEqual(snapshot(ini), before)
            self.assertEqual(exported["keys"], 4)
            data = json.loads(template.read_text(encoding="utf-8"))
            self.assertEqual(data["format"], "polaris-cam-smoke-views")
            self.assertEqual(data["views"]["start"], START)
            self.assertEqual(data["views"]["target_mark_world"], "24.123400000,121.234500000,32.5000")
            self.assertEqual([item["key"] for item in data["views"]["keys"]], KEYS[:4])
            # Not over an existing file, and never over the ini.
            with self.assertRaises(BatchError):
                export_template(template, ini_path=ini)
            with self.assertRaises(BatchError):
                export_template(ini, ini_path=ini)
            self.assertEqual(snapshot(ini), before)
            # The template alone (no ini) makes the same five jobs.
            from_ini = submit_smoke(ini_path=ini, motion_dir=folder / "a", batch_id="smoke-ini")
            ini.unlink()
            code, payload = run_cli(
                smoke_main, ["--motion-dir", str(folder / "b"), "submit", "--template", str(template), "--batch-id", "smoke-tpl", "--json"]
            )
            self.assertEqual(code, 0, payload)
            for left, right in zip(from_ini["jobs"], payload["jobs"]):
                self.assertEqual(read_job_ini(Path(left["queue_ini"]))["motion"], read_job_ini(Path(right["queue_ini"]))["motion"])
            # Lists of numbers are taken too.
            data["views"]["end"] = [-2, 3, 12, -6, 25, 0, 0.7]
            data["views"]["end_world"] = None
            (folder / "views2.json").write_text(json.dumps(data), encoding="utf-8")
            got = submit_smoke(template_path=folder / "views2.json", motion_dir=folder / "c")
            line = read_job_ini(Path(got["jobs"][0]["queue_ini"]))["motion"]
            self.assertEqual(line["end"], "-2,3,12,-6,25,0,0.7")
            self.assertNotIn("end_world", line)

    def test_cli_export_and_blank_template(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            ini = write_ini(folder, ini_text(), "utf-8")
            code, payload = run_cli(smoke_main, ["--json", "submit", "--ini", str(ini), "--export-template", str(folder / "out.json")])
            self.assertEqual(code, 0, payload)
            self.assertEqual(payload["command"], "export-template")
            self.assertTrue((folder / "out.json").is_file())
            blank = folder / "blank.json"
            code, payload = run_cli(smoke_main, ["--json", "submit", "--ini", str(ini), "--init-template", str(blank)])
            self.assertEqual(code, 0, payload)
            self.assertEqual(init_template(folder / "blank2.json", ini_path=ini)["blank"], True)
            # A blank template says what is missing and queues nothing.
            code, payload = run_cli(smoke_main, ["--motion-dir", str(folder / "m"), "--json", "submit", "--template", str(blank)])
            self.assertEqual(code, 1)
            for word in ("缺起點（start）", "缺終點（end）", "缺目標點（target_mark）", "曲線關鍵點只有 0 個"):
                self.assertIn(word, payload["error"])
            self.assertEqual(queue_files(folder / "m"), [])


def _take(motion: Path, stem: str, path: dict, marks: dict | None) -> Path:
    base = write_take(motion, stem)
    json_path = base.with_suffix(".json")
    info = json.loads(json_path.read_text(encoding="utf-8"))
    info["path"] = path
    if marks is not None:
        info["marks"] = marks
    json_path.write_text(json.dumps(info), encoding="utf-8")
    return json_path


def _recorded_batch(folder: Path) -> tuple[Path, dict, dict]:
    """Five smoke jobs, recorded: four takes (the view the same, not the same,
    not comparable, not checked) and one that failed (the connection closed)."""
    motion = folder / "motion"
    ini = write_ini(folder, ini_text(), "utf-8")
    result = submit_smoke(ini_path=ini, motion_dir=motion, batch_id="smoke-done")
    jobs = {job["label"]: job["job_id"] for job in result["jobs"]}
    line = {"kind": "line"}
    takes = {
        "01-line": _take(
            motion,
            "take-20261217-080001",
            line,
            {"from": {"fov": 0.85}, "to": {"fov": 0.7}, "view_before": "end", "start_picture": None,
             "end_picture": {"measured": True, "same": True}, "start_comparable": True, "end_comparable": True},
        ),
        "02-orbit-frame": _take(
            motion,
            "take-20261217-080101",
            {"kind": "orbit", "orbit": {"look": "frame"}},
            {"from": {"fov": 0.85}, "to": None, "view_before": "start", "start_picture": {"measured": True, "same": False},
             "end_picture": None, "start_comparable": True, "end_comparable": False},
        ),
        "03-orbit-center": _take(
            motion,
            "take-20261217-080201",
            {"kind": "orbit", "orbit": {"look": "center"}},
            {"from": {"fov": 0.85}, "to": None, "view_before": "elsewhere", "start_picture": None, "end_picture": None,
             "start_comparable": False, "end_comparable": False},
        ),
        "05-curve-catmull-keys": _take(
            motion,
            "take-20261217-080401",
            {"kind": "curve", "curve": {"kind": "catmull-rom", "look": "keys"}},
            {"from": {"fov": 0.9}, "to": {"fov": 0.9}, "view_before": "elsewhere", "start_picture": None, "end_picture": None,
             "start_comparable": True, "end_comparable": True},
        ),
    }
    for label, take_json in takes.items():
        simulate_viewer_success(motion, jobs[label], take_json, "smoke-done", label)
    simulate_viewer_failure(
        motion,
        jobs["04-orbit-fixed"],
        "smoke-done",
        "04-orbit-fixed",
        summary=CLOSED,
        failed={"format": "polaris-cam-motion-failed", "ok": False, "why": CLOSED},
    )
    return motion, jobs, takes


class SummaryTest(unittest.TestCase):
    def check_rows(self, summary: dict, jobs: dict, takes: dict, *, analysed: bool) -> None:
        rows = {row["label"]: row for row in summary["rows"]}
        self.assertEqual([row["label"] for row in summary["rows"]], LABELS)
        self.assertEqual([row["index"] for row in summary["rows"]], [1, 2, 3, 4, 5])
        expect = {
            "01-line": ("直線 marks", "成功", "一致"),
            "02-orbit-frame": ("繞圈 frame", "成功", "不一致"),
            "03-orbit-center": ("繞圈 center", "成功", "不適用"),
            "04-orbit-fixed": ("繞圈 fixed", "失敗", "失敗未產檔"),
            "05-curve-catmull-keys": ("曲線 catmull·keys", "成功", "未驗證"),
        }
        for label, (mode, recorded, reproduced) in expect.items():
            row = rows[label]
            self.assertEqual(row["job_id"], jobs[label])
            self.assertEqual((row["path_mode"], row["recorded"], row["reproduced"]), (mode, recorded, reproduced), label)
            if label in takes:
                stem = takes[label].stem
                self.assertEqual(row["files"], "%s.mp4 / %s.json" % (stem, stem))
                if analysed:
                    self.assertIn(row["verdict"], {"PASS", "WARN", "FAIL"})
                    self.assertNotEqual(row["reason"], "")
        failed = rows["04-orbit-fixed"]
        self.assertEqual(failed["verdict"], "FAIL")
        self.assertEqual(failed["files"], "failed-%s.json" % jobs["04-orbit-fixed"])
        self.assertIn("the simulator closed the connection", failed["reason"])
        self.assertNotIn("診斷", failed["reason"])
        counts = summary["counts"]
        self.assertEqual((counts["jobs"], counts["ok"], counts["failed"], counts["pending"]), (5, 4, 1, 0))
        self.assertEqual(counts["reproduced"]["一致"], 1)
        self.assertEqual(counts["reproduced"]["不一致"], 1)
        self.assertEqual(counts["reproduced"]["不適用"], 1)
        self.assertEqual(counts["reproduced"]["未驗證"], 1)
        self.assertEqual(counts["reproduced"]["失敗未產檔"], 1)
        self.assertTrue(summary["complete"])

    def check_files(self, motion: Path, batch_id: str) -> tuple[str, dict]:
        reports = motion / "batch" / "reports"
        md = (reports / ("%s.summary.md" % batch_id)).read_text(encoding="utf-8")
        data = json.loads((reports / ("%s.summary.json" % batch_id)).read_text(encoding="utf-8"))
        self.assertEqual(data["format"], "polaris-cam-batch-summary")
        self.assertEqual(data["batch_id"], batch_id)
        for header in ("鏡頭（label／job_id）", "路徑與模式", "錄影", "判定", "取景重現", "原因摘要", "檔名"):
            self.assertIn(header, md)
        for label in LABELS:
            self.assertIn(label, md)
        self.assertFalse(list(reports.glob("*.tmp")))
        return md, data

    def test_watch_writes_the_table_and_the_notify_points_to_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            motion, jobs, takes = _recorded_batch(folder)
            cfg = write_fast_config(folder)
            logs: list[str] = []
            counts = watch_batch(motion_dir=motion, config_path=cfg, once=True, log=lambda *a: logs.append(" ".join(map(str, a))))
            self.assertEqual(counts.get("errors"), 0)
            md, data = self.check_files(motion, "smoke-done")
            self.check_rows(data, jobs, takes, analysed=True)
            self.assertIn("一致", md)
            self.assertTrue(any("總表" in line for line in logs))
            complete = json.loads((motion / "batch" / "mirai" / "outbox" / "batch-smoke-done.complete.notify.json").read_text(encoding="utf-8"))
            # The fields there have always been, unchanged; the table's are added.
            for key in ("schema", "event", "notification_id", "batch_id", "verdict", "summary", "notified", "jobs"):
                self.assertIn(key, complete)
            self.assertEqual(complete["event"], "batch_complete")
            self.assertTrue(complete["summary"].startswith("批次 smoke-done 已全部出結果"))
            self.assertEqual(complete["summary_md"], str((motion / "batch" / "reports" / "smoke-done.summary.md").resolve()))
            self.assertTrue(complete["summary_json"].endswith("smoke-done.summary.json"))
            self.assertIn("成功 4、失敗 1", complete["summary_text"])
            self.assertIn("一致 1、不一致 1、不適用 1、未驗證 1", complete["summary_text"])

    def test_process_once_through_batch_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            motion, jobs, takes = _recorded_batch(folder)
            cfg = write_fast_config(folder)
            code, payload = run_cli(batch_run_main, ["--motion-dir", str(motion), "--json", "process-once", "--config", str(cfg)])
            self.assertEqual(code, 0, payload)
            _md, data = self.check_files(motion, "smoke-done")
            self.check_rows(data, jobs, takes, analysed=True)
            # Run again by hand: the same table, from the files and the state.
            code, again = run_cli(smoke_main, ["--motion-dir", str(motion), "--json", "summary", "--batch-id", "smoke-done"])
            self.assertEqual(code, 0, again)
            self.check_rows(again, jobs, takes, analysed=True)

    def test_summary_without_a_watcher(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            motion, jobs, takes = _recorded_batch(folder)
            # One take was analysed on its own (analyze_take.py): its report is read.
            report = takes["01-line"].with_name(takes["01-line"].stem + ".report.json")
            report.write_text(json.dumps({"verdict": "WARN", "summary": "位置誤差偏大"}, ensure_ascii=False), encoding="utf-8")
            code, summary = run_cli(smoke_main, ["--motion-dir", str(motion), "--json", "summary"])
            self.assertEqual(code, 0, summary)
            self.assertEqual(summary["batch_id"], "smoke-done")
            self.check_rows(summary, jobs, takes, analysed=False)
            rows = {row["label"]: row for row in summary["rows"]}
            self.assertEqual((rows["01-line"]["verdict"], rows["01-line"]["reason"]), ("WARN", "位置誤差偏大"))
            self.assertEqual(rows["02-orbit-frame"]["verdict"], "未分析")
            self.assertIn("batch_run.py", rows["02-orbit-frame"]["reason"])
            self.assertIn("PASS 0、WARN 1、FAIL 1、未分析 3", summary["text"])
            self.check_files(motion, "smoke-done")
            # Without the state file too: the result files alone.
            (motion / "batch" / "state" / "smoke-done.json").unlink()
            (motion / "batch" / "done" / "broken.result.json").write_text("{not json", encoding="utf-8")
            code, summary = run_cli(batch_run_main, ["--motion-dir", str(motion), "--json", "summary"])
            self.assertEqual(code, 0, summary)
            self.check_rows(summary, jobs, takes, analysed=False)

    def test_summary_of_a_batch_still_recording(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            motion = folder / "motion"
            ini = write_ini(folder, ini_text(), "utf-8")
            result = submit_smoke(ini_path=ini, motion_dir=motion, batch_id="smoke-half")
            first = result["jobs"][0]
            take_json = _take(motion, "take-20261217-090001", {"kind": "line"}, None)
            simulate_viewer_success(motion, first["job_id"], take_json, "smoke-half", first["label"])
            summary = summarize_batch(motion_dir=motion)
            self.assertFalse(summary["complete"])
            self.assertEqual(summary["counts"]["pending"], 4)
            self.assertEqual(summary["rows"][0]["recorded"], "成功")
            self.assertEqual(summary["rows"][1]["recorded"], "未錄")
            self.assertIn("未錄 4", summary["text"])
            with self.assertRaises(BatchError):
                summarize_batch("no-such-batch", motion_dir=motion)

    def test_summary_with_no_batch(self):
        with tempfile.TemporaryDirectory() as tmp:
            code, payload = run_cli(smoke_main, ["--motion-dir", tmp, "--json", "summary"])
            self.assertEqual(code, 1)
            self.assertFalse(payload["ok"])

    def test_reproduction_words(self):
        line = {"path": {"kind": "line"}}
        self.assertEqual(reproduction_from_take({"path": {"kind": "line"}}), "不適用")
        marks = {"start_comparable": True, "end_comparable": True}
        same = {"same": True}
        other = {"same": False}
        self.assertEqual(reproduction_from_take({**line, "marks": {**marks, "view_before": "start", "start_picture": same}}), "一致")
        self.assertEqual(reproduction_from_take({**line, "marks": {**marks, "view_before": "end", "end_picture": other}}), "不一致")
        self.assertEqual(reproduction_from_take({**line, "marks": {**marks, "view_before": "unknown", "end_picture": same}}), "一致")
        self.assertEqual(reproduction_from_take({**line, "marks": {**marks, "view_before": "unknown", "end_picture": other}}), "未驗證")
        orbit = {"path": {"kind": "orbit"}}
        self.assertEqual(
            reproduction_from_take({**orbit, "marks": {**marks, "view_before": "end", "start_picture": other, "end_comparable": True}}),
            "未驗證",
        )
        self.assertEqual(reproduction_from_summary("取景重現：錄影前 MSFS 的畫面還停在終點的取景上，Cam 跑到終點時畫面和它一致（差 0.2、0.1 px）。"), "一致")
        self.assertEqual(reproduction_from_summary("注意：……取景沒有重現，這份先不要拿去合成"), "不一致")
        self.assertEqual(reproduction_from_summary("取景重現：鏡頭沿行進方向看，第一張和最後一張不是記下的取景，不比對。"), "不適用")
        self.assertEqual(reproduction_from_summary("取景重現：沒有驗（錄影前 MSFS 的畫面不在起點或終點的取景上）。"), "未驗證")
        self.assertIsNone(reproduction_from_summary("ok"))


if __name__ == "__main__":
    unittest.main()
