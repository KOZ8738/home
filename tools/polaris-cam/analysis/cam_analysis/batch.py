# Polaris Cam batch queue: submit jobs, watch Viewer results, stop a run.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import configparser
import re
import time
from pathlib import Path

from .atomic import atomic_write_json, atomic_write_text, file_stable, now_iso, read_json_object
from .config import load_thresholds
from .pipeline import analyze_take
from .take_io import IncompleteTake, TakeError, default_motion_dir

SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
SAFE_KEY = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
PATH_UNSAFE = set('<>:"/\\|?*') | {"\n", "\r", "\t", "\0"}

MOTION_KEYS = (
    "camera",
    "seconds",
    "move",
    "turn",
    "zoom",
    "ease",
    "lead",
    "tail",
    "fps",
    "height",
    "slate",
    "slate_pitch",
    "slate_roll",
    "settle",
    "ground",
    "confirm",
    "usercfg",
    "path",
    "start",
    "end",
    "start_world",
    "end_world",
)

INT_KEYS = {"camera", "fps", "height", "settle", "confirm"}
FLOAT_KEYS = {"seconds", "zoom", "lead", "tail", "slate", "slate_pitch", "slate_roll"}
TRIPLE_KEYS = {"move", "turn"}
EMPTY_OK = {"ground", "usercfg", "start", "end", "start_world", "end_world"}

TERMINAL_JOB = {"done_analyzed", "failed", "passed", "rerecord_requested"}
RESULT_JOB = {"done_analyzed", "failed", "passed", "rerecord_requested"}


class BatchError(Exception):
    """The batch request is invalid or cannot be completed."""


def resolve_motion_dir(motion_dir: str | Path | None = None) -> Path:
    return Path(motion_dir) if motion_dir else default_motion_dir()


def batch_dirs(motion_dir: str | Path | None = None) -> dict[str, Path]:
    root = resolve_motion_dir(motion_dir) / "batch"
    return {
        "motion": resolve_motion_dir(motion_dir),
        "root": root,
        "queue": root / "queue",
        "running": root / "running",
        "done": root / "done",
        "state": root / "state",
        "outbox": root / "mirai" / "outbox",
        "decisions": root / "decisions",
        "stop": root / "stop.flag",
    }


def ensure_batch_dirs(motion_dir: str | Path | None = None) -> dict[str, Path]:
    dirs = batch_dirs(motion_dir)
    for key in ("queue", "running", "done", "state", "outbox", "decisions"):
        dirs[key].mkdir(parents=True, exist_ok=True)
    return dirs


def assert_safe_id(value: str, what: str) -> str:
    text = str(value or "").strip()
    if not text or text in {".", ".."} or ".." in text:
        raise BatchError("%s 不合法：%s" % (what, value))
    if any(ch in PATH_UNSAFE for ch in text) or any(ord(ch) < 32 for ch in text):
        raise BatchError("%s 含非法路徑字元：%s" % (what, value))
    if not SAFE_ID.match(text):
        raise BatchError("%s 只允許英數、點、底線與連字號：%s" % (what, value))
    return text


def assert_ini_text(value: str, what: str) -> str:
    text = "" if value is None else str(value)
    if any(ch in text for ch in "\r\n\0"):
        raise BatchError("%s 不能含換行或控制字元" % what)
    if "[" in text or "]" in text:
        raise BatchError("%s 不能含 INI 區段括號" % what)
    return text


def safe_label(label: str) -> str:
    text = assert_ini_text(str(label or "").strip(), "label")
    if not text:
        raise BatchError("shot 缺少 label")
    chars = []
    for ch in text:
        if ch.isascii() and (ch.isalnum() or ch in "-_."):
            chars.append(ch)
        else:
            chars.append("-")
    cleaned = "".join(chars).strip("-.")
    if not cleaned:
        cleaned = "shot"
    return cleaned[:48]


def _as_text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, (list, tuple)):
        return ",".join(_as_text(item) for item in value)
    if isinstance(value, dict):
        raise BatchError("motion 的值不能是物件")
    return str(value).strip()


def _is_number(text: str) -> bool:
    try:
        float(text)
        return True
    except ValueError:
        return False


def validate_motion(motion: dict | None) -> dict[str, str]:
    if motion is None:
        motion = {}
    if not isinstance(motion, dict):
        raise BatchError("motion 必須是物件")
    cleaned = {}
    for raw_key, raw_value in motion.items():
        key = str(raw_key).strip()
        if not SAFE_KEY.match(key):
            raise BatchError("motion 鍵名不合法：%s" % raw_key)
        if key not in MOTION_KEYS:
            raise BatchError("未知的 motion 鍵：%s" % key)
        value = assert_ini_text(_as_text(raw_value), "motion.%s" % key)
        if not value and key not in EMPTY_OK:
            raise BatchError("motion.%s 不能空白" % key)
        if key in INT_KEYS and value:
            if not re.fullmatch(r"-?\d+", value):
                raise BatchError("motion.%s 必須是整數" % key)
        elif key in FLOAT_KEYS and value:
            if not _is_number(value):
                raise BatchError("motion.%s 必須是數字" % key)
        elif key in TRIPLE_KEYS and value:
            parts = [p.strip() for p in value.split(",")]
            if len(parts) != 3 or not all(_is_number(p) for p in parts):
                raise BatchError("motion.%s 必須是三個數字，以逗號分隔" % key)
        elif key == "path" and value:
            if value not in {"mount", "marks"}:
                raise BatchError("motion.path 只能是 mount 或 marks")
        elif key == "fps" and value:
            fps = int(value)
            if fps < 10 or fps > 60:
                raise BatchError("motion.fps 要在 10 到 60 之間")
        elif key == "height" and value:
            height = int(value)
            if height < 360 or height > 2160:
                raise BatchError("motion.height 要在 360 到 2160 之間")
        elif key == "seconds" and value:
            if float(value) <= 0:
                raise BatchError("motion.seconds 必須大於 0")
        elif key == "zoom" and value:
            if float(value) <= 0:
                raise BatchError("motion.zoom 必須大於 0")
        cleaned[key] = value
    if "fps" in cleaned:
        fps = int(cleaned["fps"])
        if fps < 10 or fps > 60:
            raise BatchError("motion.fps 要在 10 到 60 之間")
    if "height" in cleaned:
        height = int(cleaned["height"])
        if height < 360 or height > 2160:
            raise BatchError("motion.height 要在 360 到 2160 之間")
    return cleaned


def default_batch_id() -> str:
    stamp = time.strftime("%Y%m%d-%H%M%S")
    return "batch-%s" % stamp


def _unique_batch_id(dirs: dict[str, Path], wanted: str | None) -> str:
    base = assert_safe_id(wanted, "batch_id") if wanted else default_batch_id()
    candidate = base
    n = 2
    while (dirs["state"] / ("%s.json" % candidate)).exists():
        candidate = "%s-%d" % (base, n)
        n += 1
        assert_safe_id(candidate, "batch_id")
    return candidate


def make_job_id(batch_id: str, index: int, label: str, attempt: int) -> str:
    job_id = "%s-%03d-%s-a%d" % (batch_id, index, safe_label(label), attempt)
    return assert_safe_id(job_id, "job_id")


def job_ini_text(
    *,
    job_id: str,
    batch_id: str,
    label: str,
    attempt: int,
    motion: dict[str, str],
    parent_job_id: str | None = None,
) -> str:
    lines = [
        "[job]",
        "id=%s" % job_id,
        "batch_id=%s" % batch_id,
        "label=%s" % assert_ini_text(label, "label"),
        "attempt=%d" % int(attempt),
        "skip_confirm_dialog=1",
    ]
    if parent_job_id:
        lines.append("parent_job_id=%s" % parent_job_id)
    lines.append("")
    lines.append("[motion]")
    lines.append("; same keys as polaris-cam.ini [motion]; omitted keys use Viewer defaults")
    for key in MOTION_KEYS:
        if key in motion:
            lines.append("%s=%s" % (key, motion[key]))
    for key, value in motion.items():
        if key not in MOTION_KEYS:
            lines.append("%s=%s" % (key, value))
    lines.append("")
    return "\n".join(lines)


def write_job_ini(path: Path, text: str) -> None:
    atomic_write_text(path, text)


def read_job_ini(path: Path) -> dict:
    parser = configparser.RawConfigParser()
    parser.optionxform = str
    try:
        read = parser.read(path, encoding="utf-8")
    except (OSError, configparser.Error) as exc:
        raise BatchError("讀不到 job INI：%s（%s）" % (path, exc)) from exc
    if not read:
        raise BatchError("找不到 job INI：%s" % path)
    job = dict(parser.items("job")) if parser.has_section("job") else {}
    motion = dict(parser.items("motion")) if parser.has_section("motion") else {}
    return {"job": job, "motion": motion, "path": path}


def find_job_ini(dirs: dict[str, Path], job_id: str) -> Path | None:
    name = "%s.ini" % job_id
    for folder in ("done", "running", "queue"):
        path = dirs[folder] / name
        if path.is_file():
            return path
    return None


def job_id_taken(dirs: dict[str, Path], job_id: str) -> bool:
    if find_job_ini(dirs, job_id):
        return True
    if (dirs["done"] / ("%s.result.json" % job_id)).is_file():
        return True
    return False


def state_path(dirs: dict[str, Path], batch_id: str) -> Path:
    return dirs["state"] / ("%s.json" % batch_id)


def load_state(dirs: dict[str, Path], batch_id: str) -> dict | None:
    return read_json_object(state_path(dirs, batch_id))


def save_state(dirs: dict[str, Path], state: dict) -> None:
    state["updated_at"] = now_iso()
    atomic_write_json(state_path(dirs, state["batch_id"]), state)


def list_states(dirs: dict[str, Path]) -> list[dict]:
    if not dirs["state"].is_dir():
        return []
    items = []
    for path in dirs["state"].glob("*.json"):
        data = read_json_object(path)
        if data and data.get("batch_id"):
            items.append(data)
    items.sort(key=lambda item: item.get("created_at") or "", reverse=True)
    return items


def find_job_record(dirs: dict[str, Path], job_id: str) -> tuple[dict, dict] | tuple[None, None]:
    for state in list_states(dirs):
        jobs = state.get("jobs") or {}
        if job_id in jobs:
            return state, jobs[job_id]
    return None, None


def load_batch_list(path: str | Path) -> dict:
    data = read_json_object(Path(path))
    if data is None:
        raise BatchError("批次清單不是有效的 JSON 物件：%s" % path)
    shots = data.get("shots")
    if not isinstance(shots, list) or not shots:
        raise BatchError("批次清單需要非空的 shots 陣列")
    return data


def submit_batch(
    list_path: str | Path,
    *,
    motion_dir: str | Path | None = None,
) -> dict:
    dirs = ensure_batch_dirs(motion_dir)
    payload = load_batch_list(list_path)
    wanted = payload.get("batch_id")
    if wanted is not None:
        wanted = str(wanted).strip() or None
    if wanted and (dirs["state"] / ("%s.json" % assert_safe_id(wanted, "batch_id"))).exists():
        raise BatchError("batch_id 已存在：%s" % wanted)
    batch_id = _unique_batch_id(dirs, wanted)

    jobs = {}
    latest = {}
    written = []
    for index, shot in enumerate(payload["shots"], start=1):
        if not isinstance(shot, dict):
            raise BatchError("shots[%d] 必須是物件" % (index - 1))
        label = assert_ini_text(str(shot.get("label") or "").strip(), "label")
        if not label:
            raise BatchError("shots[%d] 缺少 label" % (index - 1))
        motion = validate_motion(shot.get("motion") or {})
        job_id = make_job_id(batch_id, index, label, 1)
        if job_id_taken(dirs, job_id):
            raise BatchError("job_id 碰撞：%s" % job_id)
        ini_path = dirs["queue"] / ("%s.ini" % job_id)
        write_job_ini(
            ini_path,
            job_ini_text(
                job_id=job_id,
                batch_id=batch_id,
                label=label,
                attempt=1,
                motion=motion,
            ),
        )
        jobs[job_id] = {
            "job_id": job_id,
            "label": label,
            "attempt": 1,
            "index": index,
            "status": "queued",
            "parent_job_id": None,
            "verdict": None,
            "result_json": None,
            "take_json": None,
            "failed_json": None,
            "report_json": None,
            "report_md": None,
            "contact_jpg": None,
            "summary": None,
            "next_job_id": None,
            "motion": motion,
            "updated_at": now_iso(),
        }
        latest[label] = job_id
        written.append({"job_id": job_id, "queue_ini": str(ini_path.resolve()), "label": label})

    state = {
        "schema": 1,
        "batch_id": batch_id,
        "created_at": now_iso(),
        "updated_at": now_iso(),
        "status": "running",
        "complete_notified": False,
        "complete_job_ids": [],
        "jobs": jobs,
        "latest_by_label": latest,
    }
    save_state(dirs, state)
    return {
        "ok": True,
        "batch_id": batch_id,
        "jobs": written,
        "state_json": str(state_path(dirs, batch_id).resolve()),
        "queue_dir": str(dirs["queue"].resolve()),
    }


def set_stop_flag(motion_dir: str | Path | None = None, *, clear: bool = False) -> dict:
    dirs = ensure_batch_dirs(motion_dir)
    flag = dirs["stop"]
    if clear:
        if flag.exists():
            flag.unlink()
        return {"ok": True, "stopped": False, "stop_flag": str(flag.resolve()), "cleared": True}
    atomic_write_text(flag, "stop\n")
    return {"ok": True, "stopped": True, "stop_flag": str(flag.resolve()), "cleared": False}


def _abs_or_none(path: str | Path | None) -> str | None:
    if not path:
        return None
    candidate = Path(path)
    try:
        return str(candidate.resolve())
    except OSError:
        return str(candidate)


def _resolve_maybe(path_text: str | None, motion_dir: Path) -> Path | None:
    if not path_text:
        return None
    given = Path(path_text)
    if given.is_file():
        return given
    if not given.is_absolute():
        alt = motion_dir / given
        if alt.is_file():
            return alt
        alt = motion_dir / "batch" / given
        if alt.is_file():
            return alt
    return given if given.is_file() else given


def _take_paths(take_json: Path) -> list[Path]:
    return [take_json, take_json.with_suffix(".csv"), take_json.with_suffix(".mp4")]


def _trio_ready(take_json: Path) -> bool:
    return all(p.is_file() and p.stat().st_size > 0 for p in _take_paths(take_json))


def _contact_for_notify(path: Path | None) -> str | None:
    if path is None or not path.is_file():
        return None
    try:
        size = path.stat().st_size
    except OSError:
        return None
    if size <= 0 or size >= 2_000_000:
        return None
    return str(path.resolve())


def summarize_failed(result: dict, failed_path: Path | None) -> str:
    parts = []
    summary = str(result.get("summary") or "").strip()
    if summary:
        parts.append(summary)
    data = read_json_object(failed_path) if failed_path and failed_path.is_file() else None
    if data:
        for key in ("reason", "summary", "error", "why", "message"):
            text = str(data.get(key) or "").strip()
            if text and text not in parts:
                parts.append(text)
                break
        addons = data.get("camera_addons")
        if addons:
            text = "camera_addons：%s" % addons
            if text not in parts:
                parts.append(text)
    if result.get("cancelled"):
        parts.append("已取消")
    if not parts:
        parts.append("錄影失敗")
    return "；".join(parts)


def _ensure_state_for_result(dirs: dict[str, Path], result: dict) -> dict:
    batch_id = str(result.get("batch_id") or "").strip()
    job_id = str(result.get("job_id") or "").strip()
    if batch_id:
        state = load_state(dirs, batch_id)
        if state:
            return state
    if job_id:
        state, _job = find_job_record(dirs, job_id)
        if state:
            return state
    if not batch_id:
        batch_id = "batch-unknown"
        try:
            batch_id = assert_safe_id(batch_id, "batch_id")
        except BatchError:
            batch_id = "batch-unknown"
    state = {
        "schema": 1,
        "batch_id": batch_id if SAFE_ID.match(batch_id or "") else "batch-unknown",
        "created_at": now_iso(),
        "updated_at": now_iso(),
        "status": "running",
        "complete_notified": False,
        "complete_job_ids": [],
        "jobs": {},
        "latest_by_label": {},
    }
    save_state(dirs, state)
    return state


def _job_from_result(state: dict, result: dict) -> dict:
    job_id = str(result.get("job_id") or "")
    jobs = state.setdefault("jobs", {})
    if job_id in jobs:
        return jobs[job_id]
    label = str(result.get("label") or job_id)
    record = {
        "job_id": job_id,
        "label": label,
        "attempt": int(result.get("attempt") or 1),
        "index": None,
        "status": "queued",
        "parent_job_id": None,
        "verdict": None,
        "result_json": None,
        "take_json": None,
        "failed_json": None,
        "report_json": None,
        "report_md": None,
        "contact_jpg": None,
        "summary": None,
        "next_job_id": None,
        "motion": {},
        "updated_at": now_iso(),
    }
    jobs[job_id] = record
    latest = state.setdefault("latest_by_label", {})
    prev = latest.get(label)
    if not prev:
        latest[label] = job_id
    else:
        prev_attempt = int((jobs.get(prev) or {}).get("attempt") or 0)
        if int(record["attempt"]) >= prev_attempt:
            latest[label] = job_id
    return record


def latest_jobs(state: dict) -> list[dict]:
    jobs = state.get("jobs") or {}
    latest = state.get("latest_by_label") or {}
    out = []
    if latest:
        for label, job_id in latest.items():
            if job_id in jobs:
                out.append(jobs[job_id])
        return out
    # Fallback: highest attempt per label.
    by_label = {}
    for job in jobs.values():
        label = job.get("label") or job.get("job_id")
        prev = by_label.get(label)
        if prev is None or int(job.get("attempt") or 0) >= int(prev.get("attempt") or 0):
            by_label[label] = job
    return list(by_label.values())


def batch_has_all_results(state: dict) -> bool:
    jobs = latest_jobs(state)
    if not jobs:
        return False
    return all((job.get("status") in RESULT_JOB) for job in jobs)


def _mark_job(job: dict, **fields) -> None:
    job.update(fields)
    job["updated_at"] = now_iso()


def process_result_file(
    result_path: Path,
    *,
    motion_dir: str | Path | None = None,
    config_path: str | Path | None = None,
    stable_seconds: float = 1.0,
    log=print,
) -> str:
    """Process one result file.

    Returns: processed, skipped, pending, or ignored.
    """
    from .mirai import write_batch_complete_notify, write_job_notify

    dirs = ensure_batch_dirs(motion_dir)
    if not result_path.is_file():
        return "ignored"
    if not file_stable(result_path, stable_seconds):
        return "pending"
    result = read_json_object(result_path)
    if result is None:
        log("略過無法讀取的結果檔：%s" % result_path.name)
        return "ignored"
    job_id = str(result.get("job_id") or result_path.name.replace(".result.json", "")).strip()
    if not job_id:
        log("結果檔缺少 job_id：%s" % result_path.name)
        return "ignored"

    state = _ensure_state_for_result(dirs, result)
    job = _job_from_result(state, result)
    if job.get("status") in TERMINAL_JOB and job.get("processed_result"):
        return "skipped"

    motion_root = dirs["motion"]
    ok = bool(result.get("ok")) and not bool(result.get("cancelled"))
    take_json_text = result.get("take_json")
    take_json = _resolve_maybe(str(take_json_text) if take_json_text else None, motion_root)
    if ok and take_json is None and result.get("take_stem"):
        take_json = motion_root / ("%s.json" % result.get("take_stem"))

    notify_event = "take_ready"
    verdict = "FAIL"
    summary = ""
    report_json = report_md = contact = None
    failed_json = None

    if ok:
        if take_json is None or not take_json.is_file():
            return "pending"
        if not _trio_ready(take_json):
            return "pending"
        trio = _take_paths(take_json)
        try:
            sizes_before = tuple(p.stat().st_size for p in trio)
        except OSError:
            return "pending"
        if stable_seconds > 0:
            time.sleep(stable_seconds)
        try:
            sizes_after = tuple(p.stat().st_size for p in trio)
        except OSError:
            return "pending"
        if sizes_before != sizes_after:
            return "pending"
        try:
            report = analyze_take(
                take_json,
                config_path=config_path,
                require_complete=True,
            )
        except IncompleteTake as exc:
            log("%s  take 還在寫：%s" % (job_id, exc))
            return "pending"
        except TakeError as exc:
            ok = False
            summary = "分析失敗：%s" % exc
            verdict = "FAIL"
            notify_event = "take_failed"
        except Exception as exc:  # noqa: BLE001 — keep the watcher alive
            log("%s  分析例外：%s" % (job_id, exc))
            return "pending"
        else:
            verdict = str(report.get("verdict") or "FAIL")
            summary = str(report.get("summary") or verdict)
            report_json = report.get("report_json")
            report_md = report.get("report_md")
            contact = _contact_for_notify(Path(report["contact"]) if report.get("contact") else None)
            notify_event = "take_ready"
            _mark_job(
                job,
                status="done_analyzed",
                verdict=verdict,
                summary=summary,
                take_json=_abs_or_none(take_json),
                report_json=_abs_or_none(report_json),
                report_md=_abs_or_none(report_md),
                contact_jpg=contact,
                result_json=str(result_path.resolve()),
                processed_result=True,
                failed_json=None,
            )
    if not ok or notify_event == "take_failed":
        failed_text = result.get("failed_json")
        failed_path = _resolve_maybe(str(failed_text) if failed_text else None, motion_root)
        if failed_path is not None and not failed_path.is_file():
            # Give a still-writing failed json a chance; if the result itself is final, continue.
            if failed_text and not Path(str(failed_text)).is_absolute():
                failed_path = motion_root / str(failed_text)
        if failed_path is not None and failed_path.is_file() and not file_stable(failed_path, min(stable_seconds, 0.05)):
            return "pending"
        if not summary:
            summary = summarize_failed(result, failed_path if failed_path and failed_path.is_file() else None)
        verdict = "FAIL"
        notify_event = "take_failed"
        failed_json = _abs_or_none(failed_path) if failed_path and failed_path.is_file() else (
            str(failed_text) if failed_text else None
        )
        _mark_job(
            job,
            status="failed",
            verdict=verdict,
            summary=summary,
            take_json=None,
            report_json=None,
            report_md=None,
            contact_jpg=None,
            result_json=str(result_path.resolve()),
            processed_result=True,
            failed_json=failed_json,
        )

    write_job_notify(
        dirs,
        event=notify_event,
        state=state,
        job=job,
        verdict=verdict,
        summary=summary,
        report_json=job.get("report_json"),
        report_md=job.get("report_md"),
        contact_jpg=job.get("contact_jpg"),
        failed_json=job.get("failed_json"),
    )
    if batch_has_all_results(state):
        write_batch_complete_notify(dirs, state)
        state["status"] = "complete"
    save_state(dirs, state)
    log("%s  %s" % (job_id, summary))
    return "processed"


def iter_result_files(dirs: dict[str, Path]) -> list[Path]:
    if not dirs["done"].is_dir():
        return []
    return sorted(dirs["done"].glob("*.result.json"))


def process_pending(
    *,
    motion_dir: str | Path | None = None,
    config_path: str | Path | None = None,
    stable_seconds: float | None = None,
    log=print,
) -> dict:
    dirs = ensure_batch_dirs(motion_dir)
    thresholds = load_thresholds(config_path)
    wait = float(thresholds["watch"]["stable_seconds"] if stable_seconds is None else stable_seconds)
    counts = {"processed": 0, "skipped": 0, "pending": 0, "ignored": 0, "errors": 0}
    for path in iter_result_files(dirs):
        try:
            status = process_result_file(
                path,
                motion_dir=dirs["motion"],
                config_path=config_path,
                stable_seconds=wait,
                log=log,
            )
        except KeyboardInterrupt:
            raise
        except Exception as exc:  # noqa: BLE001 — one bad job must not stop the rest
            counts["errors"] += 1
            log("%s  處理失敗：%s" % (path.name, exc))
            continue
        counts[status] = counts.get(status, 0) + 1
    return counts


def watch_batch(
    *,
    motion_dir: str | Path | None = None,
    config_path: str | Path | None = None,
    once: bool = False,
    log=print,
) -> dict:
    thresholds = load_thresholds(config_path)
    poll = float(thresholds["watch"]["poll_seconds"])
    once_timeout = float(thresholds["watch"].get("once_timeout_seconds", 30))
    dirs = ensure_batch_dirs(motion_dir)
    log("監看批次結果 %s" % dirs["done"])
    started = time.time()
    last = {"processed": 0, "skipped": 0, "pending": 0, "ignored": 0, "errors": 0}
    while True:
        try:
            last = process_pending(
                motion_dir=dirs["motion"],
                config_path=config_path,
                log=log,
            )
        except KeyboardInterrupt:
            raise
        except Exception as exc:  # noqa: BLE001 — never crash the watcher
            log("本輪監看失敗：%s" % exc)
            last = {"processed": 0, "skipped": 0, "pending": 1, "ignored": 0, "errors": 1}
        if once:
            if last.get("pending", 0) == 0 or (time.time() - started) >= once_timeout:
                return last
            time.sleep(poll)
            continue
        time.sleep(poll)


def enqueue_rerecord(
    *,
    motion_dir: str | Path | None = None,
    job_id: str,
    overrides: dict[str, str] | None = None,
    force: bool = False,
) -> dict:
    dirs = ensure_batch_dirs(motion_dir)
    job_id = assert_safe_id(job_id, "job_id")
    state, job = find_job_record(dirs, job_id)
    if state is None or job is None:
        raise BatchError("找不到 job：%s" % job_id)
    if job.get("next_job_id") and not force:
        next_id = job["next_job_id"]
        queue_path = dirs["queue"] / ("%s.ini" % next_id)
        existing = find_job_ini(dirs, next_id)
        return {
            "ok": True,
            "idempotent": True,
            "job_id": job_id,
            "decision": "rerecord",
            "new_job_id": next_id,
            "queue_ini": str((existing or queue_path).resolve()),
            "batch_id": state["batch_id"],
            "attempt": int((state.get("jobs") or {}).get(next_id, {}).get("attempt") or (int(job.get("attempt") or 1) + 1)),
        }

    ini_path = find_job_ini(dirs, job_id)
    motion = dict(job.get("motion") or {})
    label = job.get("label") or job_id
    if ini_path is not None:
        parsed = read_job_ini(ini_path)
        if parsed["motion"]:
            motion = {k: v for k, v in parsed["motion"].items() if not str(k).startswith(";")}
        label = parsed["job"].get("label") or label
    motion = validate_motion({**motion, **(overrides or {})})

    attempt = int(job.get("attempt") or 1) + 1
    index = int(job.get("index") or 1)
    batch_id = state["batch_id"]
    while True:
        new_id = make_job_id(batch_id, index, label, attempt)
        if not job_id_taken(dirs, new_id) and new_id not in (state.get("jobs") or {}):
            break
        attempt += 1

    queue_path = dirs["queue"] / ("%s.ini" % new_id)
    write_job_ini(
        queue_path,
        job_ini_text(
            job_id=new_id,
            batch_id=batch_id,
            label=str(label),
            attempt=attempt,
            motion=motion,
            parent_job_id=job_id,
        ),
    )
    state.setdefault("jobs", {})[new_id] = {
        "job_id": new_id,
        "label": label,
        "attempt": attempt,
        "index": index,
        "status": "queued",
        "parent_job_id": job_id,
        "verdict": None,
        "result_json": None,
        "take_json": None,
        "failed_json": None,
        "report_json": None,
        "report_md": None,
        "contact_jpg": None,
        "summary": None,
        "next_job_id": None,
        "motion": motion,
        "updated_at": now_iso(),
    }
    state.setdefault("latest_by_label", {})[label] = new_id
    state["status"] = "running"
    state["complete_notified"] = False
    _mark_job(job, status="rerecord_requested", next_job_id=new_id)
    save_state(dirs, state)
    return {
        "ok": True,
        "idempotent": False,
        "job_id": job_id,
        "decision": "rerecord",
        "new_job_id": new_id,
        "queue_ini": str(queue_path.resolve()),
        "batch_id": batch_id,
        "attempt": attempt,
        "parent_job_id": job_id,
    }
