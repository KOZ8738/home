# Polaris Cam 0.3.12 one-click smoke batch: five takes from the views marked in
# MSFS, and a summary table of a batch's results.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.
#
# submit: polaris-cam.ini (read only, never written) or a views template JSON
#   -> the views the user marked (start, end, target_mark, key1..keyN, each
#   with its optional _world) -> five jobs through submit_batch(): a line
#   between the marks, the three orbit looks around the marked target, and a
#   Catmull-Rom curve through the keys.
# summary: batch\done\*.result.json, with the take's .json and its
#   .report.json when there are, -> batch\reports\<batch_id>.summary.md / .json.
#   batch_complete calls it too (write_batch_summary), so a watcher leaves the
#   table beside the notify; without one, `smoke_batch.py summary` makes it
#   from the files alone.

from __future__ import annotations

import math
import tempfile
import time
from pathlib import Path

from .atomic import atomic_write_json, atomic_write_text, now_iso, read_json_object
from .config import decode_ini_bytes, parse_profile_text, settings_ini_path
from .batch import (
    CURVE_MAX_KEYS,
    CURVE_MIN_KEYS,
    BatchError,
    assert_safe_id,
    batch_dirs,
    batch_lock,
    chaseplane_blocked,
    ensure_batch_dirs,
    failure_kind_label,
    failure_kind_of,
    find_job_ini,
    latest_jobs,
    list_states,
    load_state,
    parse_ascii_numbers,
    read_job_ini,
    read_json_lenient,
    resolve_inside_motion,
    submit_batch,
    summarize_failed,
    validate_motion,
)
from .lock import LockError
from .mirai import (
    NOTIFY_PENDING,
    label_job_ids,
    notify_breakdown_of,
    notify_counts_of,
    notify_index,
    notify_status_of_label,
)

TEMPLATE_FORMAT = "polaris-cam-smoke-views"
SUMMARY_FORMAT = "polaris-cam-batch-summary"

# The views a smoke batch needs, and how to mark each in the window's menu.
MARK_HELP = {
    "start": ("起點", "把 MSFS 的鏡頭擺到起點，選「運動控制：記下起點（MSFS 現在的畫面）」"),
    "end": ("終點", "把 MSFS 的鏡頭擺到終點，選「運動控制：記下終點（MSFS 現在的畫面）」"),
    "target_mark": ("目標點", "把 MSFS 的鏡頭移到要繞的中心，選「運動控制：記下目標點（繞圈中心＝MSFS 現在鏡頭的位置）」"),
}
KEY_HELP = "把 MSFS 的鏡頭依序擺到每個取景，各選一次「運動控制：加一個曲線關鍵點（MSFS 現在的畫面）」"

# The five jobs: label, what they say in the table, and their [motion].
SMOKE_SHOTS = (
    ("01-line", {"path": "marks"}),
    ("02-orbit-frame", {"path": "orbit", "orbit_from": "start", "target": "mark", "orbit_look": "frame"}),
    ("03-orbit-center", {"path": "orbit", "orbit_from": "start", "target": "mark", "orbit_look": "center"}),
    ("04-orbit-fixed", {"path": "orbit", "orbit_from": "start", "target": "mark", "orbit_look": "fixed"}),
    ("05-curve-catmull-keys", {"path": "curve", "curve": "catmull", "curve_look": "keys"}),
)


# --- polaris-cam.ini, read only ------------------------------------------------------


def default_ini_path() -> Path:
    """polaris-cam.ini where the Viewer reads it (config.settings_ini_path)."""
    return settings_ini_path()


def read_ini_readonly(path: str | Path) -> dict:
    """polaris-cam.ini's [motion], opened for reading only: never written,
    never created, never locked for writing."""
    path = Path(path)
    if not path.is_file():
        raise BatchError(
            "找不到 polaris-cam.ini：%s\n先開 polaris-cam.exe（0.3.12 以上）並在 MSFS 記下取景（0.3.13 起也可以用「取景…」面板寫入），或用 --ini 指定、--template 改用取景範本。" % path
        )
    try:
        with open(path, "rb") as handle:
            data = handle.read()
    except OSError as exc:
        raise BatchError("讀不到 polaris-cam.ini：%s（%s）" % (path, exc)) from exc
    text, encoding = decode_ini_bytes(data)
    sections = parse_profile_text(text)
    return {"path": str(path), "encoding": encoding, "motion": dict(sections.get("motion") or {})}


# --- the views ------------------------------------------------------------------------


def _text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, (list, tuple)):
        return ",".join(str(item) for item in value)
    return str(value).strip()


def _check_mark(problems: list[str], key: str, name: str, how: str, value: str) -> str | None:
    if not value:
        problems.append("缺%s（%s）：%s。" % (name, key, how))
        return None
    try:
        parse_ascii_numbers(value, 7, key)
    except BatchError:
        problems.append("%s（%s）讀不懂（要 7 個數字：位置 3、Pbh 3、fov 1）：%s，重新記一次。" % (name, key, how))
        return None
    return value


def _check_world(warnings: list[str], key: str, value: str) -> str | None:
    if not value:
        return None
    try:
        parse_ascii_numbers(value, 3, key)
    except BatchError:
        warnings.append("%s 讀不懂（要 3 個數字：緯度、經度、高度），這次不帶它。" % key)
        return None
    return value


def collect_views(values: dict[str, str], *, source: str) -> dict:
    """start, end, target_mark and key1..keyN (each with its _world when it has
    one) from [motion]-style keys. Anything missing, unreadable or out of
    order: one BatchError naming each view still to be marked in MSFS."""
    values = {str(k).strip().lower(): _text(v) for k, v in values.items()}
    problems: list[str] = []
    warnings: list[str] = []
    views: dict = {}
    for key, (name, how) in MARK_HELP.items():
        mark = _check_mark(problems, key, name, how, values.get(key, ""))
        if mark is not None:
            views[key] = mark
            world = _check_world(warnings, key + "_world", values.get(key + "_world", ""))
            if world is not None:
                views[key + "_world"] = world
    keys: list[dict] = []
    first_blank = None
    for n in range(1, CURVE_MAX_KEYS + 1):
        key = "key%d" % n
        text = values.get(key, "")
        if not text:
            first_blank = n
            break
        try:
            parse_ascii_numbers(text, 7, key)
        except BatchError:
            problems.append("曲線關鍵點 %s 讀不懂（要 7 個數字）：選「運動控制：清除曲線關鍵點」後，%s。" % (key, KEY_HELP))
            first_blank = None
            break
        entry = {"key": text}
        world = _check_world(warnings, key + "_world", values.get(key + "_world", ""))
        if world is not None:
            entry["world"] = world
        keys.append(entry)
    if first_blank is not None:
        for n in range(first_blank, CURVE_MAX_KEYS + 1):
            key = "key%d" % n
            if values.get(key):
                problems.append(
                    "曲線關鍵點跳號：有 %s 但沒有 key%d。選「運動控制：清除曲線關鍵點」後，%s（從 key1 連續記 3 個以上）。"
                    % (key, first_blank, KEY_HELP)
                )
                break
            if values.get(key + "_world"):
                problems.append(
                    "曲線關鍵點 %s_world 沒有 %s。選「運動控制：清除曲線關鍵點」後，%s（從 key1 連續記 3 個以上）。" % (key, key, KEY_HELP)
                )
                break
    if not any(p.startswith("曲線關鍵點") for p in problems) and len(keys) < CURVE_MIN_KEYS:
        problems.append(
            "曲線關鍵點只有 %d 個（至少要 %d 個，還差 %d 個）：%s。" % (len(keys), CURVE_MIN_KEYS, CURVE_MIN_KEYS - len(keys), KEY_HELP)
        )
    if problems:
        raise BatchError(
            "%s 的取景還不能排 5 段測試，請先到 MSFS 補記：\n%s"
            % (source, "\n".join("- %s" % p for p in problems))
        )
    views["keys"] = keys
    return {"views": views, "warnings": warnings}


def views_from_ini(path: str | Path) -> dict:
    ini = read_ini_readonly(path)
    got = collect_views(ini["motion"], source="polaris-cam.ini（%s）" % ini["path"])
    got.update({"source": ini["path"], "encoding": ini["encoding"]})
    return got


def _template_values(data: dict) -> dict[str, str]:
    views = data.get("views")
    if not isinstance(views, dict):
        raise BatchError("取景範本缺少 views 物件")
    values: dict[str, str] = {}
    for key in ("start", "end", "target_mark"):
        values[key] = _text(views.get(key))
        values[key + "_world"] = _text(views.get(key + "_world"))
    keys = views.get("keys") or []
    if not isinstance(keys, list):
        raise BatchError("取景範本的 views.keys 必須是陣列")
    if len(keys) > CURVE_MAX_KEYS:
        raise BatchError("取景範本的曲線關鍵點最多 %d 個（現在 %d 個）" % (CURVE_MAX_KEYS, len(keys)))
    for n, item in enumerate(keys, start=1):
        if isinstance(item, dict):
            values["key%d" % n] = _text(item.get("key"))
            values["key%d_world" % n] = _text(item.get("world"))
        else:
            values["key%d" % n] = _text(item)
    return values


def views_from_template(path: str | Path) -> dict:
    path = Path(path)
    data = read_json_object(path)
    if data is None:
        raise BatchError("取景範本不是有效的 JSON 物件：%s" % path)
    if data.get("format") not in (None, TEMPLATE_FORMAT):
        raise BatchError("取景範本的 format 不是 %s：%s" % (TEMPLATE_FORMAT, path))
    got = collect_views(_template_values(data), source="取景範本（%s）" % path)
    got.update({"source": str(path), "encoding": "utf-8"})
    return got


def _template_payload(views: dict, *, source: str | None) -> dict:
    keys = []
    for item in views.get("keys") or []:
        keys.append({"key": item.get("key", ""), "world": item.get("world")})
    return {
        "format": TEMPLATE_FORMAT,
        "version": 1,
        "exported_at": now_iso(),
        "source": source,
        "_help": "Polaris Cam 0.3.14f1 取景範本：smoke_batch.py submit --template <這個檔> 會用這些取景排 5 段測試。"
        "點是 7 個數字（位置 3、Pbh 3、fov 1），_world／world 是 3 個（緯度、經度、高度，可為 null）。",
        "views": {
            "start": views.get("start", ""),
            "start_world": views.get("start_world"),
            "end": views.get("end", ""),
            "end_world": views.get("end_world"),
            "target_mark": views.get("target_mark", ""),
            "target_mark_world": views.get("target_mark_world"),
            "keys": keys,
        },
    }


def _refuse_overwrite(out: Path, protected: Path | None) -> None:
    if protected is not None:
        try:
            if out.resolve() == protected.resolve():
                raise BatchError("不能把範本寫到 polaris-cam.ini 本身：%s" % out)
        except OSError:
            pass
    if out.exists():
        raise BatchError("檔案已存在，不覆蓋：%s（請換一個檔名或先刪掉）" % out)


def export_template(out_path: str | Path, *, ini_path: str | Path | None = None) -> dict:
    """polaris-cam.ini's views (read only) into a template JSON to reuse."""
    ini = Path(ini_path) if ini_path else default_ini_path()
    out = Path(out_path)
    _refuse_overwrite(out, ini)
    got = views_from_ini(ini)
    out.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_json(out, _template_payload(got["views"], source=got["source"]))
    return {
        "ok": True,
        "template": str(out.resolve()),
        "source": got["source"],
        "encoding": got["encoding"],
        "keys": len(got["views"]["keys"]),
        "warnings": got["warnings"],
    }


def init_template(out_path: str | Path, *, ini_path: str | Path | None = None) -> dict:
    """A blank template: the views to fill in (or to export from polaris-cam.ini instead)."""
    out = Path(out_path)
    _refuse_overwrite(out, Path(ini_path) if ini_path else default_ini_path())
    blank = {"start": "", "end": "", "target_mark": "", "keys": [{"key": "", "world": None} for _ in range(CURVE_MIN_KEYS)]}
    payload = _template_payload(blank, source=None)
    payload["_example"] = {
        "start": "1.25,2.5,-18,-3,-15,0,0.85",
        "start_world": "24.123456789,121.234567891,30.5",
        "keys": [{"key": "0,2,0,0,0,0,0.9", "world": None}],
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_json(out, payload)
    return {"ok": True, "template": str(out.resolve()), "blank": True}


# --- the five jobs ---------------------------------------------------------------------


def smoke_shots(views: dict, *, seconds=None, orbit_sweep=None) -> list[dict]:
    """The five jobs' labels and [motion] for these views. seconds and
    orbit_sweep only when given: otherwise the Viewer's polaris-cam.ini has them."""
    extra: dict[str, str] = {}
    if seconds is not None:
        extra.update(validate_motion({"seconds": seconds}, partial=True))
    sweep: dict[str, str] = {}
    if orbit_sweep is not None:
        sweep = validate_motion({"orbit_sweep": orbit_sweep}, partial=True)

    def with_world(motion: dict, key: str) -> None:
        motion[key] = views[key]
        if views.get(key + "_world"):
            motion[key + "_world"] = views[key + "_world"]

    shots = []
    for label, base in SMOKE_SHOTS:
        motion = dict(base)
        motion.update(extra)
        if motion["path"] == "marks":
            with_world(motion, "start")
            with_world(motion, "end")
        elif motion["path"] == "orbit":
            motion.update(sweep)
            with_world(motion, "start")
            with_world(motion, "target_mark")
        else:
            for n, item in enumerate(views["keys"], start=1):
                motion["key%d" % n] = item["key"]
                if item.get("world"):
                    motion["key%d_world" % n] = item["world"]
        shots.append({"label": label, "motion": validate_motion(motion)})
    return shots


def submit_smoke(
    *,
    ini_path: str | Path | None = None,
    template_path: str | Path | None = None,
    motion_dir: str | Path | None = None,
    batch_id: str | None = None,
    seconds=None,
    orbit_sweep=None,
) -> dict:
    """The five jobs into batch\\queue, all at once or none (submit_batch)."""
    if template_path:
        got = views_from_template(template_path)
    else:
        got = views_from_ini(Path(ini_path) if ini_path else default_ini_path())
    shots = smoke_shots(got["views"], seconds=seconds, orbit_sweep=orbit_sweep)
    if batch_id:
        assert_safe_id(batch_id, "batch_id")
    dirs = ensure_batch_dirs(motion_dir)
    # submit_batch reads a list file: one in a folder of its own, gone after.
    listing = {"shots": shots}
    if batch_id:
        listing["batch_id"] = batch_id
    with tempfile.TemporaryDirectory(prefix="polaris-cam-smoke-") as folder:
        list_path = Path(folder) / "smoke-shots.json"
        atomic_write_json(list_path, listing)
        result = submit_batch(list_path, motion_dir=dirs["motion"])
    result.update(
        {
            "source": got["source"],
            "encoding": got["encoding"],
            "keys": len(got["views"]["keys"]),
            "warnings": got["warnings"],
            "summary_md": str((dirs["root"] / "reports" / ("%s.summary.md" % result["batch_id"])).resolve()),
        }
    )
    return result


# --- the summary table ----------------------------------------------------------------

REPRODUCED_WORDS = ("一致", "不一致", "不適用", "未驗證", "失敗未產檔", "未錄")


def _one_line(text, limit: int = 160) -> str:
    line = " ".join(str(text or "").replace("\r", " ").replace("\n", " ").split())
    return line if len(line) <= limit else line[: limit - 1] + "…"


def _fixed_mode(seconds) -> str:
    """定點 10 秒, or 定點（照 ini） when the seconds are not known here."""
    try:
        number = float(seconds)
    except (TypeError, ValueError):
        return "定點（照 ini）"
    return "定點 %g 秒" % number if math.isfinite(number) and number > 0 else "定點（照 ini）"


def path_mode(motion: dict, take: dict | None) -> str:
    """直線 marks／繞圈 frame／曲線 catmull·keys／定點 10 秒: what the take
    recorded when its .json says, else what the job asked for."""
    path = (take or {}).get("path") if isinstance((take or {}).get("path"), dict) else None
    kind = (path or {}).get("kind")
    if kind == "fixed":
        held = path.get("fixed") if isinstance(path.get("fixed"), dict) else {}
        return _fixed_mode(held.get("seconds", motion.get("seconds")))
    if kind == "orbit":
        look = ((path.get("orbit") or {}).get("look")) or motion.get("orbit_look") or "?"
        return "繞圈 %s" % look
    if kind == "curve":
        curve = path.get("curve") or {}
        name = "catmull" if str(curve.get("kind") or "").startswith("catmull") else (curve.get("kind") or motion.get("curve") or "?")
        return "曲線 %s·%s" % (name, curve.get("look") or motion.get("curve_look") or "?")
    if kind == "line":
        marks = take.get("marks") if isinstance(take.get("marks"), dict) else None
        return "直線 marks" if (marks and marks.get("from")) or motion.get("path") == "marks" else "直線 mount"
    word = motion.get("path") or "mount"
    if word == "fixed":
        return _fixed_mode(motion.get("seconds"))
    if word == "orbit":
        return "繞圈 %s" % (motion.get("orbit_look") or "（照 ini）")
    if word == "curve":
        return "曲線 %s·%s" % (motion.get("curve") or "（照 ini）", motion.get("curve_look") or "（照 ini）")
    return "直線 %s" % word


def reproduction_from_take(take: dict) -> str:
    """取景重現, as the Viewer's result says it, from the take's .json: 一致,
    不一致, 不適用 (no marked view its pictures are: a line from the mount, an
    orbit with center or from the mount, a curve looking at a target or along
    its way) or 未驗證 (the view was moved before the take). A fixed take
    (定點) is its start's, as an orbit from the start is."""
    marks = take.get("marks")
    if not isinstance(marks, dict):
        return "不適用"
    start_ok = bool(marks.get("start_comparable"))
    end_ok = bool(marks.get("end_comparable"))
    kind = ((take.get("path") or {}) if isinstance(take.get("path"), dict) else {}).get("kind")
    if kind in ("orbit", "fixed"):
        end_ok = False
    if not start_ok and not end_ok:
        return "不適用"
    view = marks.get("view_before")
    start = marks.get("start_picture") if isinstance(marks.get("start_picture"), dict) else None
    end = marks.get("end_picture") if isinstance(marks.get("end_picture"), dict) else None
    if kind in ("orbit", "fixed"):
        at = view == "start"
        picture = start
    else:
        at = view in ("start", "end")
        if view == "end":
            picture = end
        elif view == "start":
            picture = start
        else:
            picture = end if (end and end.get("same")) or not (start and start.get("same")) else start
    if picture is None:
        return "未驗證"
    if picture.get("same"):
        return "一致"
    return "不一致" if at else "未驗證"


def reproduction_from_summary(summary: str) -> str | None:
    """The same from the Viewer's result summary, when the .json is not there."""
    text = str(summary or "")
    if "取景沒有重現" in text:
        return "不一致"
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("取景重現："):
            continue
        if "不比對" in line:
            return "不適用"
        if "沒有驗" in line:
            return "未驗證"
        if "一致" in line:
            return "一致"
    return None


def _failure_reason(result: dict, failed: Path | None) -> str:
    """Why a take failed: the Viewer's own first paragraph (its diagnosis
    block comes after a blank line), or what failed-*.json says."""
    head = str(result.get("summary") or "").strip().split("\n\n")[0].strip()
    if head:
        return _one_line(head + ("；已取消" if result.get("cancelled") else ""), 200)
    # summarize_failed puts the failure_kind first itself.
    return _one_line(summarize_failed(result, failed), 200)


def _inside(path_text, motion_root: Path) -> Path | None:
    if not path_text:
        return None
    try:
        path = resolve_inside_motion(str(path_text), motion_root)
    except BatchError:
        return None
    return path if path and path.is_file() else None


def _take_json_for(result: dict, motion_root: Path) -> Path | None:
    take = _inside(result.get("take_json"), motion_root)
    if take is None and result.get("ok") and result.get("take_stem"):
        stem = str(result.get("take_stem"))
        if Path(stem).name == stem:
            take = _inside(stem + ".json", motion_root)
    return take


def _report_for(take_json: Path | None) -> dict | None:
    if take_json is None:
        return None
    return read_json_object(take_json.with_name(take_json.stem + ".report.json"))


def _job_motion(dirs: dict, job: dict) -> dict:
    motion = dict(job.get("motion") or {})
    if motion:
        return motion
    try:
        path = find_job_ini(dirs, str(job.get("job_id") or ""))
    except BatchError:
        path = None
    if path is not None:
        try:
            return dict(read_job_ini(path)["motion"])
        except BatchError:
            return {}
    return {}


def summary_row(
    dirs: dict,
    job: dict,
    index: int,
    notify: dict | None = None,
    *,
    batch_id: str | None = None,
    job_ids: list[str] | None = None,
) -> dict:
    """One label's row. 通知狀態 covers the label's own notifications over
    every attempt (job_ids: all of them; the outbox's with that batch and
    label too), never the Viewer's system alerts."""
    job_id = str(job.get("job_id") or "")
    motion_root = dirs["motion"]
    result = None
    try:
        result = read_json_object(dirs["done"] / ("%s.result.json" % assert_safe_id(job_id, "job_id")))
    except BatchError:
        result = None
    motion = _job_motion(dirs, job)
    row = {
        "index": index,
        "label": job.get("label") or job_id,
        "job_id": job_id,
        "attempt": int(job.get("attempt") or 1),
        "path_mode": path_mode(motion, None),
        "recorded": "未錄",
        "verdict": "—",
        "reproduced": "未錄",
        "reason": "還沒有結果（queue 裡等待，或正在錄）",
        "files": "—",
        "chaseplane_blocked": False,
        "take_json": None,
        "failed_json": None,
        "report_json": None,
        "result_json": None,
        "failure_kind": None,
        "notify_status": notify_status_of_label(
            notify if notify is not None else notify_index(dirs),
            batch_id or job.get("batch_id"),
            job.get("label") or job_id,
            list(job_ids or []) or [job_id],
        ),
    }
    if result is None:
        return row
    row["result_json"] = str((dirs["done"] / ("%s.result.json" % job_id)).resolve())
    ok = bool(result.get("ok")) and not bool(result.get("cancelled"))
    if not ok:
        failed = _inside(result.get("failed_json"), motion_root)
        # Blocked only on failed-*.json's chaseplane: true; a leftover (chaseplane_seen) is not.
        failed_data = read_json_object(failed) if failed else None
        blocked = chaseplane_blocked(failed_data)
        reason = _failure_reason(result, failed)
        if blocked and "ChasePlane" not in reason:
            reason = _one_line("ChasePlane 擋住鏡頭：" + reason, 200)
        kind = failure_kind_of(result, failed_data)
        label = failure_kind_label(kind)
        if label and not reason.startswith(label):
            reason = _one_line("%s：%s" % (label, reason), 200)
        row["failure_kind"] = kind
        row.update(
            {
                "recorded": "取消" if result.get("cancelled") else "失敗",
                "verdict": "FAIL",
                "reproduced": "失敗未產檔",
                "reason": reason,
                "files": failed.name if failed else "—",
                "chaseplane_blocked": blocked,
                "failed_json": str(failed.resolve()) if failed else None,
            }
        )
        return row
    take_json = _take_json_for(result, motion_root)
    take = read_json_object(take_json) if take_json else None
    report = _report_for(take_json)
    row["recorded"] = "成功"
    row["path_mode"] = path_mode(motion, take)
    if take is not None:
        row["reproduced"] = reproduction_from_take(take)
    else:
        row["reproduced"] = reproduction_from_summary(result.get("summary")) or "—"
    # The watcher's verdict once it has processed the result; else the take's own report.
    verdict = job.get("verdict") if job.get("processed_result") else None
    analysis = job.get("summary") if verdict else None
    if not verdict and report:
        verdict = report.get("verdict")
        analysis = report.get("summary")
    row["verdict"] = str(verdict) if verdict else "未分析"
    if analysis:
        row["reason"] = _one_line(analysis)
    elif take_json is None:
        row["reason"] = "結果說成功，但找不到 take 的 .json"
    else:
        row["reason"] = "還沒分析（開 batch_run.py watch 或跑 batch_run.py process-once）"
    if take_json is not None:
        row["files"] = "%s / %s" % (take_json.with_suffix(".mp4").name, take_json.name)
        row["take_json"] = str(take_json.resolve())
        report_path = take_json.with_name(take_json.stem + ".report.json")
        row["report_json"] = str(report_path.resolve()) if report_path.is_file() else None
    return row


def _jobs_from_results(dirs: dict, batch_id: str) -> list[dict]:
    """A batch's jobs from done\\*.result.json alone (no state file): the latest attempt of each label."""
    by_label: dict[str, dict] = {}
    for path in sorted(dirs["done"].glob("*.result.json")) if dirs["done"].is_dir() else []:
        data = read_json_object(path)
        if not data or str(data.get("batch_id") or "") != batch_id:
            continue
        job_id = str(data.get("job_id") or "")
        if not job_id or path.name != "%s.result.json" % job_id:
            continue
        label = str(data.get("label") or job_id)
        record = {"job_id": job_id, "label": label, "attempt": int(data.get("attempt") or 1)}
        prev = by_label.get(label)
        if prev is None or record["attempt"] >= prev["attempt"]:
            by_label[label] = record
    return list(by_label.values())


def _label_job_ids_from_results(dirs: dict, batch_id: str) -> dict[str, list[str]]:
    """Each label's job_ids, every attempt, from done\\*.result.json alone."""
    groups: dict[str, list[str]] = {}
    for path in sorted(dirs["done"].glob("*.result.json")) if dirs["done"].is_dir() else []:
        data = read_json_object(path)
        if not data or str(data.get("batch_id") or "") != batch_id:
            continue
        job_id = str(data.get("job_id") or "")
        if not job_id or path.name != "%s.result.json" % job_id:
            continue
        groups.setdefault(str(data.get("label") or job_id), []).append(job_id)
    return groups


def _ordered(jobs: list[dict]) -> list[dict]:
    def key(job: dict):
        index = job.get("index")
        return (0 if isinstance(index, int) else 1, index if isinstance(index, int) else 0, str(job.get("job_id") or ""))

    return sorted(jobs, key=key)


def build_summary(dirs: dict, state: dict | None, batch_id: str) -> dict:
    jobs = latest_jobs(state) if state else _jobs_from_results(dirs, batch_id)
    groups = label_job_ids(state) if state else _label_job_ids_from_results(dirs, batch_id)
    notify = notify_index(dirs)
    rows = [
        summary_row(
            dirs,
            job,
            n,
            notify,
            batch_id=batch_id,
            job_ids=groups.get(str(job.get("label") or job.get("job_id") or "")),
        )
        for n, job in enumerate(_ordered(jobs), start=1)
    ]
    counts = {
        "jobs": len(rows),
        "ok": sum(1 for r in rows if r["recorded"] == "成功"),
        "failed": sum(1 for r in rows if r["recorded"] in ("失敗", "取消")),
        "pending": sum(1 for r in rows if r["recorded"] == "未錄"),
        "PASS": sum(1 for r in rows if r["verdict"] == "PASS"),
        "WARN": sum(1 for r in rows if r["verdict"] == "WARN"),
        "FAIL": sum(1 for r in rows if r["verdict"] == "FAIL"),
        "unanalysed": sum(1 for r in rows if r["verdict"] == "未分析"),
        "reproduced": {word: sum(1 for r in rows if r["reproduced"] == word) for word in REPRODUCED_WORDS},
        "notify_pending": sum(1 for r in rows if r["notify_status"] == NOTIFY_PENDING),
    }
    notifications = notify_breakdown_of(notify, batch_id)
    rep = counts["reproduced"]
    text = "總表 %s：%d 段，成功 %d、失敗 %d%s；PASS %d、WARN %d、FAIL %d%s；取景重現 一致 %d、不一致 %d、不適用 %d、未驗證 %d" % (
        batch_id,
        counts["jobs"],
        counts["ok"],
        counts["failed"],
        "、未錄 %d" % counts["pending"] if counts["pending"] else "",
        counts["PASS"],
        counts["WARN"],
        counts["FAIL"],
        "、未分析 %d" % counts["unanalysed"] if counts["unanalysed"] else "",
        rep["一致"],
        rep["不一致"],
        rep["不適用"],
        rep["未驗證"],
    )
    return {
        "schema": 1,
        "format": SUMMARY_FORMAT,
        "batch_id": batch_id,
        "generated_at": now_iso(),
        "complete": counts["pending"] == 0 and counts["jobs"] > 0,
        "counts": counts,
        "notifications": notifications,
        "text": text,
        "rows": rows,
    }


NOTIFY_KIND_WORDS = (("jobs", "工作通知"), ("batch", "批次完成通知"), ("alerts", "系統告警"))


def _notify_part(word: str, counts: dict) -> str:
    total = int(counts.get("total") or 0)
    pending = int(counts.get("pending") or 0)
    if not total:
        return "%s 0 則" % word
    if pending:
        return "%s %d 則（已送達 %d、待送 %d）" % (word, total, int(counts.get("delivered") or 0), pending)
    return "%s %d 則（全部送達）" % (word, total)


def notify_note(summary: dict) -> str:
    """The table's line about MIRAI: what is still waiting to be sent, the
    jobs' own notifications (the 通知狀態 column) apart from the Viewer's
    system alerts."""
    stats = summary.get("notifications") or {}
    pending = int(stats.get("pending") or 0)
    total = int(stats.get("total") or 0)
    if pending:
        head = "通知未送達（%d 則待 MIRAI 上線補送）" % pending
    elif total:
        head = "通知已全部送達（%d 則）" % total
    else:
        return "尚未產生通知"
    if not all(isinstance(stats.get(name), dict) for name, _word in NOTIFY_KIND_WORDS):
        return head
    return head + "：" + "；".join(_notify_part(word, stats[name]) for name, word in NOTIFY_KIND_WORDS)


def _cell(value) -> str:
    return str(value if value not in (None, "") else "—").replace("|", "｜").replace("\n", " ")


def summary_markdown(summary: dict) -> str:
    lines = [
        "# 批次總表：%s" % summary["batch_id"],
        "",
        "產生時間：%s" % summary["generated_at"],
        "",
        summary["text"],
        "",
        notify_note(summary),
        "",
        "| # | 鏡頭（label／job_id） | 路徑與模式 | 錄影 | 判定 | 取景重現 | 原因摘要 | 檔名 | 通知狀態 |",
        "|---|---|---|---|---|---|---|---|---|",
    ]
    for row in summary["rows"]:
        lines.append(
            "| %s | %s<br>`%s` | %s | %s | %s | %s | %s | %s | %s |"
            % (
                row["index"],
                _cell(row["label"]),
                _cell(row["job_id"]),
                _cell(row["path_mode"]),
                _cell(row["recorded"]),
                _cell(row["verdict"]),
                _cell(row["reproduced"]),
                _cell(row["reason"]),
                _cell(row["files"]),
                _cell(row.get("notify_status")),
            )
        )
    lines += [
        "",
        "取景重現：一致＝Cam 跑到記下的取景時畫面和 MSFS 一樣；不一致＝這份先不要拿去合成；"
        "不適用＝這種路徑沒有記下的取景可比（直線 mount、繞圈 center、曲線 target／tangent 等）；"
        "未驗證＝錄影前 MSFS 的鏡頭不在記下的取景上；失敗未產檔＝這段錄影失敗，沒有 take 檔。",
        "",
        "通知狀態：這個鏡頭每一次錄影（含重錄）的工作通知合起來看，不含系統告警；已送達＝都送出了；"
        "通知未送達＝還有在 batch\\mirai\\outbox\\ 等 MIRAI 上線補送的；未產生通知＝還沒有這個鏡頭的通知（還沒出結果）。"
        "系統告警（等待 MSFS、視窗縮小暫停、熔斷等）與批次完成通知只算在上面那行。這是產生總表當下的狀態；"
        "監看程式（batch_run.py watch）與 MIRAI 標記送達時會更新，也可以再跑一次 batch_run.py summary。",
        "",
    ]
    return "\n".join(lines)


def summary_paths(dirs: dict, batch_id: str) -> dict:
    folder = dirs["root"] / "reports"
    safe = assert_safe_id(batch_id, "batch_id")
    return {"md": folder / ("%s.summary.md" % safe), "json": folder / ("%s.summary.json" % safe)}


def write_batch_summary(dirs: dict, state: dict | None, batch_id: str | None = None) -> dict:
    """The table into batch\\reports\\<batch_id>.summary.md and .summary.json
    (each written whole, atomically). state: the batch's state as the caller
    holds it (under its lock), or None to go by the result files alone."""
    batch_id = assert_safe_id(str(batch_id or (state or {}).get("batch_id") or ""), "batch_id")
    summary = build_summary(dirs, state, batch_id)
    paths = summary_paths(dirs, batch_id)
    paths["md"].parent.mkdir(parents=True, exist_ok=True)
    summary["summary_md"] = str(paths["md"].resolve())
    summary["summary_json"] = str(paths["json"].resolve())
    atomic_write_text(paths["md"], summary_markdown(summary))
    atomic_write_json(paths["json"], summary)
    return summary


REFRESH_WITHIN_SECONDS = 7 * 24 * 3600


def refresh_notify_summaries(dirs: dict, *, batch_ids: list[str] | None = None, force: bool = False) -> list[str]:
    """Write a batch's table again when its notifications changed since it was
    written (通知狀態 and the line above the table). Only tables that still
    had notifications waiting, written in the last 7 days (or the batches
    named, with force: whatever they had). A batch whose lock is busy is left
    for the next time. Returns the batches rewritten."""
    folder = dirs["root"] / "reports"
    if not folder.is_dir():
        return []
    if batch_ids is not None:
        paths = []
        for batch_id in batch_ids:
            try:
                paths.append(summary_paths(dirs, batch_id)["json"])
            except BatchError:
                continue
    else:
        paths = sorted(folder.glob("*.summary.json"))
    now = time.time()
    candidates = []
    for path in paths:
        try:
            if not path.is_file() or (not force and now - path.stat().st_mtime > REFRESH_WITHIN_SECONDS):
                continue
        except OSError:
            continue
        data = read_json_lenient(path)
        if not data or not isinstance(data.get("notifications"), dict):
            continue
        if not force and not int(data["notifications"].get("pending") or 0):
            continue
        batch_id = str(data.get("batch_id") or "")
        try:
            assert_safe_id(batch_id, "batch_id")
        except BatchError:
            continue
        candidates.append((batch_id, data))
    if not candidates:
        return []
    index = notify_index(dirs)
    rewritten = []
    for batch_id, data in candidates:
        if notify_counts_of(index, batch_id) == {key: int(data["notifications"].get(key) or 0) for key in ("total", "delivered", "pending")}:
            continue
        try:
            with batch_lock(dirs, batch_id, timeout=2.0):
                write_batch_summary(dirs, load_state(dirs, batch_id), batch_id)
        except LockError:
            continue
        rewritten.append(batch_id)
    return rewritten


def latest_batch_id(dirs: dict) -> str | None:
    states = list_states(dirs)
    if states:
        return str(states[0]["batch_id"])
    newest = None
    for path in sorted(dirs["done"].glob("*.result.json")) if dirs["done"].is_dir() else []:
        data = read_json_object(path)
        batch = str((data or {}).get("batch_id") or "")
        if not batch:
            continue
        try:
            assert_safe_id(batch, "batch_id")
            stamp = path.stat().st_mtime
        except (BatchError, OSError):
            continue
        if newest is None or stamp > newest[0]:
            newest = (stamp, batch)
    return newest[1] if newest else None


def summarize_batch(batch_id: str | None = None, *, motion_dir: str | Path | None = None) -> dict:
    """smoke_batch.py summary: the table for a batch (the newest when none is
    named), from the files alone: no watcher needed, nothing analysed here."""
    dirs = batch_dirs(motion_dir)
    if not dirs["root"].is_dir():
        raise BatchError("找不到批次資料夾：%s（還沒排過批次？）" % dirs["root"])
    dirs = ensure_batch_dirs(motion_dir)
    if batch_id:
        batch_id = assert_safe_id(batch_id, "batch_id")
    else:
        batch_id = latest_batch_id(dirs)
        if not batch_id:
            raise BatchError("還沒有任何批次（batch\\state 與 batch\\done 都是空的）")
    state = load_state(dirs, batch_id)
    if state is None and not _jobs_from_results(dirs, batch_id):
        raise BatchError("找不到批次：%s" % batch_id)
    summary = write_batch_summary(dirs, state, batch_id)
    summary["ok"] = True
    return summary

