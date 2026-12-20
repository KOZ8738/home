# Polaris Cam batch queue: submit jobs, watch Viewer results, stop a run.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import configparser
import json
import math
import os
import re
import time
from datetime import datetime
from pathlib import Path

from . import lock as lock_mod
from .atomic import atomic_write_json, atomic_write_text, file_stable, now_iso, read_json_object
from .config import load_thresholds
from .lock import ExclusiveLock, LockError
from .pipeline import analyze_take
from .take_io import IncompleteTake, TakeError, default_motion_dir, resolve_take

SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
SAFE_KEY = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
ASCII_INT = re.compile(r"-?[0-9]+")
ASCII_FLOAT = re.compile(r"-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")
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
    # 0.3.12, path=orbit: around `target` from the marked start (or the mount).
    "target",
    "target_mark",
    "target_mark_world",
    "orbit_from",
    "orbit_sweep",
    "orbit_rise",
    "orbit_widen",
    "orbit_look",
    "orbit_roll",
    # 0.3.12, path=curve: through key1 .. key16 (each with its _world, below).
    "curve",
    "curve_look",
)

# A curve's keys: 3 to 16 marked views (C++ MinimumKeys / MaximumKeys).
CURVE_MIN_KEYS = 3
CURVE_MAX_KEYS = 16
CURVE_KEYS = tuple("key%d" % n for n in range(1, CURVE_MAX_KEYS + 1))
CURVE_WORLD_KEYS = tuple("%s_world" % key for key in CURVE_KEYS)
MOTION_KEYS = MOTION_KEYS + tuple(key for pair in zip(CURVE_KEYS, CURVE_WORLD_KEYS) for key in pair)

INT_KEYS = {"camera", "fps", "height", "settle", "confirm"}
FLOAT_KEYS = {
    "seconds",
    "zoom",
    "lead",
    "tail",
    "slate",
    "slate_pitch",
    "slate_roll",
    "ease",
    "ground",
    "orbit_sweep",
    "orbit_rise",
    "orbit_widen",
}
TRIPLE_KEYS = {"move", "turn"}
# A marked view as the Viewer keeps it: SimConnect's position (3), Pbh (3) and
# fov on the aircraft; and where the simulator said it was in the world (3).
MARK_KEYS = {"start", "end", "target_mark"} | set(CURVE_KEYS)
WORLD_KEYS = {"%s_world" % key for key in MARK_KEYS}
# A start / end / target mark (or its _world) may be left blank. A curve key
# may not: leave it out to keep the job's curve; a blank one would be a hole
# the Viewer refuses.
EMPTY_OK = {"ground", "usercfg"} | ((MARK_KEYS | WORLD_KEYS) - set(CURVE_KEYS) - set(CURVE_WORLD_KEYS))
# The words the Viewer's [motion] knows (motion_plan.hpp). Anything else is
# refused there too, never taken for a default.
WORD_VALUES = {
    "path": ("mount", "marks", "orbit", "curve", "fixed"),
    "orbit_from": ("start", "mount"),
    "orbit_look": ("frame", "center", "fixed"),
    "curve": ("catmull", "bezier"),
    "curve_look": ("keys", "target", "tangent"),
}
# plan_take's limits (motion_plan.hpp, motion_link.hpp): metres from the
# aircraft, and an orbit's sweep, rise, widen and roll.
MAX_OFFSET_M = 200.0
MAX_SWEEP_DEG = 360.0
MAX_ORBIT_RISE_M = 2 * MAX_OFFSET_M
MAX_ORBIT_WIDEN_M = 3 * MAX_OFFSET_M
MAX_ROLL_DEG = 180.0
# The most pictures one take has (motion_plan.hpp MaximumTakePictures): a
# fixed take (path=fixed, 0.3.15) is seconds x fps of them, with no lead or tail.
MAX_TAKE_PICTURES = 1800

TERMINAL_JOB = {"done_analyzed", "failed", "passed", "rerecord_requested"}
RESULT_JOB = {"done_analyzed", "failed", "passed", "rerecord_requested"}
DECISION_JOB = {"passed", "rerecord_requested"}

# result.json / failed-*.json failure_kind (Viewer 0.3.12 Level 2; MIRAI_CONTRACT.md),
# and viewer_gone, which only the Python watchdog writes (reap_stale_running).
FAILURE_KIND_TEXT = {
    "sim_quit": "MSFS 已關閉",
    "bridge_gone": "MSFS 連線中斷",
    "acquire_timeout": "等 MSFS 交出鏡頭逾時",
    "game_controlled": "MSFS 拿回鏡頭",
    "window_minimized": "MSFS 視窗縮小",
    "no_frames": "沒有新畫面",
    "addon_blocked": "鏡頭外掛擋住",
    "frame_generation": "畫格生成開著",
    "disk_low": "磁碟空間不足",
    "session_locked": "Windows 已鎖定",
    "cancelled": "已取消",
    "bad_job": "工作檔有誤",
    "encoder": "編碼失敗",
    "unknown": "其他原因",
    "viewer_gone": "Viewer 已結束或失聯",
}
FAILURE_KIND_RE = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
# Worth one more try by itself: the simulator, the window or the Viewer was in
# the way, not the job. Anything else (and a kind this version does not know)
# waits for a person.
RECOVERABLE_FAILURE_KINDS = frozenset(
    {"sim_quit", "bridge_gone", "acquire_timeout", "game_controlled", "no_frames", "window_minimized", "session_locked", "viewer_gone"}
)
NEVER_RETRY_FAILURE_KINDS = frozenset({"bad_job", "frame_generation", "addon_blocked", "disk_low", "cancelled", "encoder", "unknown"})
# Stop the batch at once: nothing after this one would record either.
HALT_FAILURE_KINDS = frozenset({"disk_low", "addon_blocked", "frame_generation"})
# MSFS gone or at its main menu: the Viewer waits for MSFS and backs off
# without counting the first job after (motion_batch.hpp MsfsReturn, up to 6
# times, then it counts and halts by itself). The Python breaker leaves these
# to it: they neither count towards consecutive_failures nor poison a job.
MSFS_RETRY_EXEMPT_KINDS = frozenset({"sim_quit", "bridge_gone", "acquire_timeout", "game_controlled"})
CONSECUTIVE_FAILURE_LIMIT = 3
AUTO_RETRY_BY = "auto-watchdog"
AUTO_RETRY_LIMIT = 1
PYTHON_BREAKER_REASON = "python_circuit_breaker"

# The Viewer's batch\viewer.heartbeat.json, and what the Python watchdog does
# with a job the Viewer left in running\.
HEARTBEAT_NAME = "viewer.heartbeat.json"
# No batch runs, but a message box of the Viewer's own is open (0.3.14f1): it
# takes no start.flag until the box is closed, so it is handed nothing
# (viewer_handing_off), and no job in running\ is its.
VIEWER_DIALOG_STATE = "dialog"
VIEWER_IDLE_STATES = frozenset({"idle", "halted", "standby", VIEWER_DIALOG_STATE})
# Between two states for a moment: only a stale heartbeat or the job's own
# timeout counts then.
VIEWER_SETTLING_STATES = frozenset({"starting", "stopping"})
# Waiting with a batch on (MSFS gone, its window hidden, Windows locked, MSFS at
# its pause/ESC menu, 0.3.14): no job in running\ is the Viewer's then. A take
# the lock or the menu stopped has its job moved back to queue\ (no result,
# not a failure), so the watchdog finds nothing of it in running\ and only
# forgets its pending\<id>.running.json; the wait itself may last 2 h.
VIEWER_WAITING_STATES = frozenset({"waiting_msfs", "paused_minimized", "paused_locked", "paused_menu"})
VIEWER_GONE_SUMMARY = "Viewer 已結束、當機或逾時失聯，遺留工作已由 Python 看門狗收尾。"
WATCHDOG_LOCK_TIMEOUT = 2.0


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
        "pending": root / "pending",
        "outbox": root / "mirai" / "outbox",
        "decisions": root / "decisions",
        "stop": root / "stop.flag",
        "start": root / "start.flag",
        "submit_lock": root / "state" / "_submit.lock",
    }


def ensure_batch_dirs(motion_dir: str | Path | None = None) -> dict[str, Path]:
    dirs = batch_dirs(motion_dir)
    for key in ("queue", "running", "done", "state", "pending", "outbox", "decisions"):
        dirs[key].mkdir(parents=True, exist_ok=True)
    return dirs


def batch_lock(dirs: dict[str, Path], batch_id: str, *, timeout: float | None = None) -> ExclusiveLock:
    safe = assert_safe_id(batch_id, "batch_id")
    if timeout is None:
        return ExclusiveLock(dirs["state"] / ("%s.lock" % safe))
    return ExclusiveLock(dirs["state"] / ("%s.lock" % safe), timeout=timeout)


def submit_lock(dirs: dict[str, Path]) -> ExclusiveLock:
    return ExclusiveLock(dirs["submit_lock"])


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
    if isinstance(value, float) and not math.isfinite(value):
        raise BatchError("motion 數值必須是有限數字")
    return str(value).strip()


def parse_ascii_int(text: str, what: str) -> int:
    if not ASCII_INT.fullmatch(text):
        raise BatchError("%s 必須是 ASCII 整數" % what)
    return int(text)


def parse_ascii_float(text: str, what: str) -> float:
    if not ASCII_FLOAT.fullmatch(text):
        raise BatchError("%s 必須是 ASCII 數字" % what)
    value = float(text)
    if not math.isfinite(value):
        raise BatchError("%s 必須是有限數字" % what)
    return value


def parse_ascii_numbers(text: str, count: int, what: str) -> list[float]:
    parts = [part.strip() for part in text.split(",")]
    if len(parts) != count:
        raise BatchError("%s 必須是 %d 個數字，以逗號分隔" % (what, count))
    return [parse_ascii_float(part, what) for part in parts]


def _validate_target(value: str) -> None:
    if value == "mark":
        return
    if value.startswith("ahead:"):
        ahead = parse_ascii_float(value[len("ahead:") :].strip(), "motion.target 的 ahead:")
        if ahead <= 0:
            raise BatchError("motion.target 的 ahead: 後面要接大於 0 的公尺數")
        return
    for number in parse_ascii_numbers(value, 3, "motion.target（r,u,f、mark 或 ahead:公尺）"):
        if abs(number) > MAX_OFFSET_M:
            raise BatchError("motion.target 每個數字要在 ±200 公尺以內")


def _named(motion: dict[str, str], key: str) -> bool:
    return bool(motion.get(key))


def _validate_motion_together(motion: dict[str, str]) -> None:
    """What one key cannot say alone, for a job's whole [motion]: a mark's
    _world with its mark, and a curve's keys key1 .. keyN without a gap, 3 to
    16 of them (4, 7, 10, 13 or 16 for curve=bezier)."""
    for key in sorted(MARK_KEYS):
        if _named(motion, "%s_world" % key) and not _named(motion, key):
            raise BatchError("motion.%s_world 要和 motion.%s 一起寫" % (key, key))
    if motion.get("path") == "fixed":
        _validate_fixed(motion)
        return
    numbers = [n for n, key in enumerate(CURVE_KEYS, start=1) if _named(motion, key)]
    if not numbers:
        return
    if numbers != list(range(1, len(numbers) + 1)):
        raise BatchError("motion 的曲線關鍵點要從 key1 連續寫到 keyN，中間不能跳號")
    if len(numbers) < CURVE_MIN_KEYS:
        raise BatchError("motion 的曲線關鍵點至少要 %d 個（key1..key%d）" % (CURVE_MIN_KEYS, CURVE_MIN_KEYS))
    if motion.get("curve") == "bezier" and len(numbers) % 3 != 1:
        raise BatchError("curve=bezier 的關鍵點要 4、7、10、13 或 16 個（錨點、控制桿、控制桿、錨點……）")


def _validate_fixed(motion: dict[str, str]) -> None:
    """定點錄影 (path=fixed, Viewer 0.3.15): the marked start held for
    ``seconds``. Only the start, the seconds and the fps are its; an end, a
    target or curve keys left in the job are not read (so not checked
    together: two keys are no "curve with too few keys" here). With both the
    seconds and the fps in the job, no more pictures than one take can have."""
    seconds, fps = motion.get("seconds"), motion.get("fps")
    if seconds and fps:
        pictures = math.floor(float(seconds) * int(fps) + 0.5)  # llround, as plan_take
        if pictures > MAX_TAKE_PICTURES:
            raise BatchError(
                "定點錄影太長：motion.seconds=%s、motion.fps=%s 是 %d 張，一次最多 %d 張（%s fps 時 %g 秒）"
                % (seconds, fps, pictures, MAX_TAKE_PICTURES, fps, MAX_TAKE_PICTURES / int(fps))
            )


def merge_motion(motion: dict[str, str] | None, overrides: dict[str, str] | None) -> dict[str, str]:
    """A job's [motion] with some keys replaced, the way the Viewer lays a job
    over polaris-cam.ini (motion_batch.hpp overlay_motion): a mark and its
    _world are one value, and any curve key replaces the whole curve."""
    merged = dict(motion or {})
    overrides = dict(overrides or {})
    if any(key in overrides for key in CURVE_KEYS + CURVE_WORLD_KEYS):
        for key in CURVE_KEYS + CURVE_WORLD_KEYS:
            merged.pop(key, None)
    for key in ("start", "end", "target_mark"):
        world = "%s_world" % key
        if key in overrides or world in overrides:
            merged.pop(key, None)
            merged.pop(world, None)
    merged.update(overrides)
    return merged


def validate_motion(motion: dict | None, *, partial: bool = False) -> dict[str, str]:
    """A job's [motion], each key checked as the Viewer reads it. partial: only
    some keys (a decide --override before it is laid over the job), so what
    keys say together is left for the whole."""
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
            if key in CURVE_KEYS or key in CURVE_WORLD_KEYS:
                raise BatchError("motion.%s 不能空白：不要曲線的這個點就不要寫這個鍵" % key)
            raise BatchError("motion.%s 不能空白" % key)
        if not value:
            cleaned[key] = value
            continue
        if key in INT_KEYS:
            number = parse_ascii_int(value, "motion.%s" % key)
            if key == "camera" and number < 0:
                raise BatchError("motion.camera 必須是 0 或正整數")
            if key == "fps" and (number < 10 or number > 60):
                raise BatchError("motion.fps 要在 10 到 60 之間")
            if key == "height" and (number < 360 or number > 2160):
                raise BatchError("motion.height 要在 360 到 2160 之間")
            if key == "settle" and (number < 0 or number > 120):
                raise BatchError("motion.settle 要在 0 到 120 之間")
            if key == "confirm" and number not in (0, 1):
                raise BatchError("motion.confirm 只能是 0 或 1")
        elif key in FLOAT_KEYS:
            number = parse_ascii_float(value, "motion.%s" % key)
            if key == "seconds" and number <= 0:
                raise BatchError("motion.seconds 必須大於 0")
            if key == "zoom" and number <= 0:
                raise BatchError("motion.zoom 必須大於 0")
            if key in {"lead", "tail"} and number < 0:
                raise BatchError("motion.%s 不能為負" % key)
            if key in {"slate", "slate_pitch", "slate_roll"} and abs(number) > 20:
                raise BatchError("motion.%s 要在 -20 到 20 之間" % key)
            if key == "orbit_sweep" and (number == 0 or abs(number) > MAX_SWEEP_DEG):
                raise BatchError("motion.orbit_sweep 要在 -360 到 360 度之間，而且不是 0")
            if key == "orbit_rise" and abs(number) > MAX_ORBIT_RISE_M:
                raise BatchError("motion.orbit_rise 要在 ±400 公尺以內")
            if key == "orbit_widen" and abs(number) > MAX_ORBIT_WIDEN_M:
                raise BatchError("motion.orbit_widen 要在 ±600 公尺以內")
        elif key in TRIPLE_KEYS:
            parts = [p.strip() for p in value.split(",")]
            if len(parts) != 3:
                raise BatchError("motion.%s 必須是三個數字，以逗號分隔" % key)
            for part in parts:
                parse_ascii_float(part, "motion.%s" % key)
        elif key in MARK_KEYS:
            parse_ascii_numbers(value, 7, "motion.%s（位置 3、Pbh 3、fov 1）" % key)
        elif key in WORLD_KEYS:
            parse_ascii_numbers(value, 3, "motion.%s（緯度、經度、高度）" % key)
        elif key in WORD_VALUES:
            if value not in WORD_VALUES[key]:
                raise BatchError("motion.%s 只能是 %s" % (key, "、".join(WORD_VALUES[key])))
        elif key == "orbit_roll":
            if value != "keep":
                roll = parse_ascii_float(value, "motion.orbit_roll（keep 或度數）")
                if abs(roll) > MAX_ROLL_DEG:
                    raise BatchError("motion.orbit_roll 要是 keep，或 -180 到 180 度之間的數字")
        elif key == "target":
            _validate_target(value)
        cleaned[key] = value
    if not partial:
        _validate_motion_together(cleaned)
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
    lines.append("")
    return "\r\n".join(lines)


def write_job_ini(path: Path, text: str) -> None:
    if not text.endswith("\r\n"):
        text = text.replace("\r\n", "\n").replace("\n", "\r\n")
        if not text.endswith("\r\n"):
            text += "\r\n"
    atomic_write_bytes_utf8(path, text)


def atomic_write_bytes_utf8(path: Path, text: str) -> None:
    from .atomic import atomic_write_bytes

    atomic_write_bytes(path, text.encode("utf-8"))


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
    return dirs["state"] / ("%s.json" % assert_safe_id(batch_id, "batch_id"))


def load_state(dirs: dict[str, Path], batch_id: str) -> dict | None:
    try:
        path = state_path(dirs, batch_id)
    except BatchError:
        return None
    data = read_json_object(path)
    if not data:
        return None
    try:
        file_batch = assert_safe_id(str(data.get("batch_id") or batch_id), "batch_id")
    except BatchError:
        return None
    if file_batch != assert_safe_id(batch_id, "batch_id"):
        return None
    data["batch_id"] = file_batch
    return data


def save_state(dirs: dict[str, Path], state: dict) -> None:
    batch_id = assert_safe_id(str(state.get("batch_id") or ""), "batch_id")
    state["batch_id"] = batch_id
    state["updated_at"] = now_iso()
    atomic_write_json(state_path(dirs, batch_id), state)


def list_states(dirs: dict[str, Path]) -> list[dict]:
    if not dirs["state"].is_dir():
        return []
    items = []
    for path in dirs["state"].glob("*.json"):
        try:
            batch_id = assert_safe_id(path.stem, "batch_id")
        except BatchError:
            continue
        data = load_state(dirs, batch_id)
        if data and data.get("batch_id"):
            items.append(data)
    items.sort(key=lambda item: item.get("created_at") or "", reverse=True)
    return items


def find_job_record(dirs: dict[str, Path], job_id: str) -> tuple[dict, dict] | tuple[None, None]:
    try:
        job_id = assert_safe_id(job_id, "job_id")
    except BatchError:
        return None, None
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


def _new_job_record(*, job_id: str, label: str, attempt: int, index: int | None, motion: dict, parent_job_id: str | None) -> dict:
    return {
        "job_id": job_id,
        "label": label,
        "attempt": attempt,
        "index": index,
        "status": "queued",
        "parent_job_id": parent_job_id,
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
        "processed_result": False,
        "updated_at": now_iso(),
    }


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
    if wanted:
        assert_safe_id(wanted, "batch_id")

    planned = []
    seen_labels = set()
    for index, shot in enumerate(payload["shots"], start=1):
        if not isinstance(shot, dict):
            raise BatchError("shots[%d] 必須是物件" % (index - 1))
        label = assert_ini_text(str(shot.get("label") or "").strip(), "label")
        if not label:
            raise BatchError("shots[%d] 缺少 label" % (index - 1))
        if label in seen_labels:
            raise BatchError("同一批次不能有重複的 label：%s" % label)
        seen_labels.add(label)
        motion = validate_motion(shot.get("motion") or {})
        planned.append({"index": index, "label": label, "motion": motion})

    with submit_lock(dirs):
        if wanted and (dirs["state"] / ("%s.json" % wanted)).exists():
            raise BatchError("batch_id 已存在：%s" % wanted)
        batch_id = _unique_batch_id(dirs, wanted)
        jobs = {}
        latest = {}
        written = []
        ini_payloads = []
        for item in planned:
            job_id = make_job_id(batch_id, item["index"], item["label"], 1)
            if job_id_taken(dirs, job_id) or job_id in jobs:
                raise BatchError("job_id 碰撞：%s" % job_id)
            ini_path = dirs["queue"] / ("%s.ini" % job_id)
            jobs[job_id] = _new_job_record(
                job_id=job_id,
                label=item["label"],
                attempt=1,
                index=item["index"],
                motion=item["motion"],
                parent_job_id=None,
            )
            latest[item["label"]] = job_id
            written.append({"job_id": job_id, "queue_ini": str(ini_path.resolve()), "label": item["label"]})
            ini_payloads.append(
                (
                    ini_path,
                    job_ini_text(
                        job_id=job_id,
                        batch_id=batch_id,
                        label=item["label"],
                        attempt=1,
                        motion=item["motion"],
                    ),
                )
            )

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
        with batch_lock(dirs, batch_id):
            save_state(dirs, state)
            written_paths = []
            try:
                for ini_path, text in ini_payloads:
                    write_job_ini(ini_path, text)
                    written_paths.append(ini_path)
            except Exception:
                for path in written_paths:
                    try:
                        path.unlink()
                    except OSError:
                        pass
                # Roll the state back too, so the same batch_id can be submitted again.
                try:
                    state_path(dirs, batch_id).unlink()
                except OSError:
                    pass
                raise

    return {
        "ok": True,
        "batch_id": batch_id,
        "jobs": written,
        "state_json": str(state_path(dirs, batch_id).resolve()),
        "queue_dir": str(dirs["queue"].resolve()),
    }


def _clear_breaker(state: dict) -> None:
    """A person dealt with the halt (stop.flag is gone): count from nothing."""
    state["halted"] = False
    state["consecutive_failures"] = 0
    state["halted_cleared_at"] = now_iso()


def set_stop_flag(motion_dir: str | Path | None = None, *, clear: bool = False) -> dict:
    dirs = ensure_batch_dirs(motion_dir)
    flag = dirs["stop"]
    if clear:
        if flag.exists():
            flag.unlink()
        # The newest batch, and any other the Python breaker halted, record
        # again from a count of nothing.
        reset = []
        for number, listed in enumerate(list_states(dirs)):
            if not (listed.get("halted") or (number == 0 and int(listed.get("consecutive_failures") or 0))):
                continue
            batch_id = str(listed["batch_id"])
            try:
                with batch_lock(dirs, batch_id, timeout=WATCHDOG_LOCK_TIMEOUT):
                    state = load_state(dirs, batch_id)
                    if state is None:
                        continue
                    _clear_breaker(state)
                    save_state(dirs, state)
            except (LockError, BatchError):
                continue
            reset.append(batch_id)
        return {
            "ok": True,
            "stopped": False,
            "stop_flag": str(flag.resolve()),
            "cleared": True,
            "reset_batches": reset,
            "start_flag_released": _release_quietly(dirs),
        }
    atomic_write_text(flag, "stop\r\n")
    # A start.flag Python wrote for a retry must not start the batch once a
    # person clears this stop.flag.
    return {
        "ok": True,
        "stopped": True,
        "stop_flag": str(flag.resolve()),
        "cleared": False,
        "start_flag_released": _release_quietly(dirs),
    }


def _release_quietly(dirs: dict[str, Path]) -> list[str]:
    try:
        return release_stale_start_flag(dirs, log=lambda *_: None)
    except Exception:  # noqa: BLE001 — stop itself must not fail on this
        return []


def write_stop_flag_once(dirs: dict[str, Path], reason: str) -> bool:
    """batch\\stop.flag as the Viewer writes it (``stop``, then the reason),
    only when there is none: a flag already there (the Viewer's own breaker,
    a person) is left as it is. True when this call wrote it."""
    flag = dirs["stop"]
    if flag.exists():
        return False
    atomic_write_text(flag, "stop\r\n%s\r\n" % reason)
    return True


def _abs_or_none(path: str | Path | None) -> str | None:
    if not path:
        return None
    candidate = Path(path)
    try:
        return str(candidate.resolve())
    except OSError:
        return str(candidate)


def path_inside(path: Path, root: Path) -> bool:
    try:
        resolved = path.resolve()
        base = root.resolve()
    except OSError:
        return False
    try:
        return resolved.is_relative_to(base)
    except AttributeError:
        try:
            resolved.relative_to(base)
            return True
        except ValueError:
            return False


def resolve_inside_motion(path_text: str | None, motion_dir: Path) -> Path | None:
    """Resolve a result path and require it to stay inside motion_dir."""
    if not path_text:
        return None
    given = Path(str(path_text))
    candidates = [given]
    if not given.is_absolute():
        candidates.append(motion_dir / given)
        candidates.append(motion_dir / "batch" / given)
    chosen = None
    for candidate in candidates:
        try:
            resolved = candidate.resolve()
        except OSError:
            continue
        if path_inside(resolved, motion_dir):
            chosen = resolved
            if resolved.is_file():
                return resolved
    if chosen is None:
        raise BatchError("路徑超出 motion 目錄：%s" % path_text)
    return chosen


def _take_paths(take_json: Path) -> list[Path]:
    return [take_json, take_json.with_suffix(".csv"), take_json.with_suffix(".mp4")]


def _take_media_outside(take_json: Path, motion_root: Path) -> str | None:
    """The csv/mp4 the take JSON names, if either escapes motion_root; else None.

    An unreadable JSON is left for analyze_take to report.
    """
    try:
        paths = resolve_take(take_json)
    except TakeError:
        return None
    for key in ("csv", "mp4"):
        try:
            resolve_inside_motion(str(paths[key]), motion_root)
        except BatchError:
            return str(paths[key])
    return None


def _trio_ready(take_json: Path) -> bool:
    try:
        return all(p.is_file() and p.stat().st_size > 0 for p in _take_paths(take_json))
    except OSError:
        return False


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


def chaseplane_blocked(failed: dict | None) -> bool:
    """Whether a failed take was stopped by ChasePlane: only failed-*.json's
    ``chaseplane: true`` (the Viewer's found(): running, enabled in exe.xml, or a
    package with no disabled exe.xml). ``chaseplane_seen`` and ``camera_addons``
    alone are any trace, a disabled exe.xml leftover too, and never mean that."""
    return isinstance(failed, dict) and failed.get("chaseplane") is True


def normalize_failure_kind(value) -> str | None:
    """A failure_kind as stored: None when there is none (files before Level
    2); a word this version does not know is kept, one that is not a word
    becomes ``unknown``."""
    if value is None or isinstance(value, bool):
        return None
    text = str(value).strip().lower()
    if not text:
        return None
    return text if FAILURE_KIND_RE.match(text) else "unknown"


def failure_kind_of(result: dict | None, failed: dict | None = None) -> str | None:
    """result.json's failure_kind, else failed-*.json's; None for an ok result."""
    result = result or {}
    if result.get("ok") and not result.get("cancelled"):
        return None
    kind = normalize_failure_kind(result.get("failure_kind"))
    if kind is None and isinstance(failed, dict):
        kind = normalize_failure_kind(failed.get("failure_kind"))
    return kind


def failure_kind_label(kind: str | None) -> str:
    """``MSFS 視窗縮小 [window_minimized]``: the kind in words, then as the
    Viewer wrote it; empty when there is no kind."""
    if not kind:
        return ""
    return "%s [%s]" % (FAILURE_KIND_TEXT.get(kind, "其他原因"), kind)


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
        # camera_addons names leftovers too; it is said only when ChasePlane blocked the take.
        if chaseplane_blocked(data):
            addons = str(data.get("camera_addons") or "").strip()
            text = "ChasePlane 擋住鏡頭（camera_addons：%s）" % addons if addons else "ChasePlane 擋住鏡頭"
            if text not in parts:
                parts.append(text)
    if result.get("cancelled"):
        parts.append("已取消")
    if not parts:
        parts.append("錄影失敗")
    text = "；".join(parts)
    label = failure_kind_label(failure_kind_of(result, data))
    return "%s：%s" % (label, text) if label else text


def _empty_state(batch_id: str) -> dict:
    return {
        "schema": 1,
        "batch_id": batch_id,
        "created_at": now_iso(),
        "updated_at": now_iso(),
        "status": "running",
        "complete_notified": False,
        "complete_job_ids": [],
        "jobs": {},
        "latest_by_label": {},
    }


def _job_from_result(state: dict, result: dict) -> dict:
    job_id = str(result.get("job_id") or "")
    jobs = state.setdefault("jobs", {})
    if job_id in jobs:
        return jobs[job_id]
    label = str(result.get("label") or job_id)
    record = _new_job_record(
        job_id=job_id,
        label=label,
        attempt=int(result.get("attempt") or 1),
        index=None,
        motion={},
        parent_job_id=None,
    )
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
        for _label, job_id in latest.items():
            if job_id in jobs:
                out.append(jobs[job_id])
        return out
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


def pending_path(dirs: dict[str, Path], job_id: str) -> Path:
    return dirs["pending"] / ("%s.wait.json" % assert_safe_id(job_id, "job_id"))


def load_wait(dirs: dict[str, Path], job_id: str) -> dict:
    data = read_json_object(pending_path(dirs, job_id))
    return data or {}


def save_wait(dirs: dict[str, Path], job_id: str, payload: dict) -> None:
    atomic_write_json(pending_path(dirs, job_id), payload)


def clear_wait(dirs: dict[str, Path], job_id: str) -> None:
    path = pending_path(dirs, job_id)
    try:
        if path.exists():
            path.unlink()
    except OSError:
        pass


def _watch_limits(config_path: str | Path | None) -> dict:
    thresholds = load_thresholds(config_path)
    watch = thresholds.get("watch") or {}
    return {
        "stable_seconds": float(watch.get("stable_seconds", 1.0)),
        "take_wait_seconds": float(watch.get("take_wait_seconds") or watch.get("once_timeout_seconds") or 30),
        "analyze_retry_limit": int(watch.get("analyze_retry_limit") or 3),
        "poll_seconds": float(watch.get("poll_seconds", 2)),
        "once_timeout_seconds": float(watch.get("once_timeout_seconds", 30)),
        "running_grace_seconds": max(0.0, float(watch.get("running_grace_seconds", 10.0))),
        "viewer_stale_seconds": max(0.0, float(watch.get("viewer_stale_seconds", 60.0))),
        "running_job_timeout_seconds": max(0.0, float(watch.get("running_job_timeout_seconds", 600.0))),
        "recording_job_timeout_seconds": max(0.0, float(watch.get("recording_job_timeout_seconds", 3600.0))),
    }


def _note_wait(dirs: dict[str, Path], job_id: str, reason: str) -> dict:
    current = load_wait(dirs, job_id)
    if not current.get("first_seen"):
        current["first_seen"] = time.time()
        current["first_seen_iso"] = now_iso()
    current["reason"] = reason
    current["retries"] = int(current.get("retries") or 0)
    save_wait(dirs, job_id, current)
    return current


def _wait_expired(wait: dict, seconds: float) -> bool:
    started = float(wait.get("first_seen") or 0)
    if not started:
        return False
    return (time.time() - started) >= seconds


def result_filename_stem(result_path: Path) -> str:
    name = result_path.name
    suffix = ".result.json"
    if not name.endswith(suffix):
        raise BatchError("結果檔名不正確：%s" % name)
    return name[: -len(suffix)]


def _fail_fields(
    summary: str,
    result_path: Path,
    failed_json: str | None,
    *,
    failure_kind: str | None = None,
    chaseplane: bool = False,
) -> dict:
    return {
        "status": "failed",
        "verdict": "FAIL",
        "summary": summary,
        "take_json": None,
        "report_json": None,
        "report_md": None,
        "contact_jpg": None,
        "result_json": str(result_path.resolve()),
        "processed_result": True,
        "failed_json": failed_json,
        "failure_kind": failure_kind,
        "chaseplane_blocked": bool(chaseplane),
    }


START_FLAG_TEXT = "batch\r\n"
# A live Viewer whose batch just ended (idle) or that is between two takes
# (cooldown, its heartbeat fresh): the only times Python hands it a retry.
VIEWER_HANDOFF_STATES = frozenset({"idle", "cooldown"})


def viewer_handing_off(dirs: dict[str, Path], *, stale_seconds: float = 60.0, now: float | None = None) -> str | None:
    """``idle`` or ``cooldown`` when a live Viewer says so (cooldown with a
    heartbeat no older than stale_seconds; idle is written once and never
    updated, so its pid is enough); None for any other state (recording,
    standby, waiting, paused, halted, starting, stopping, and dialog: a
    message box of the Viewer's own is open, 0.3.14f1), no heartbeat, or a
    pid that is gone."""
    heartbeat = read_heartbeat(dirs)
    if heartbeat is None:
        return None
    state = str(heartbeat.get("state") or "").strip().lower()
    if state not in VIEWER_HANDOFF_STATES or not lock_mod._pid_alive(int(heartbeat["pid"])):
        return None
    if state == "cooldown":
        updated = iso_epoch(heartbeat.get("updated_at"))
        moment = time.time() if now is None else now
        if updated is None or moment - updated > stale_seconds:
            return None
    return state


def _queued_inis(dirs: dict[str, Path]) -> list[str]:
    return sorted(path.name for path in dirs["queue"].glob("*.ini")) if dirs["queue"].is_dir() else []


def request_viewer_batch(
    dirs: dict[str, Path], job_id: str, *, stale_seconds: float = 60.0, now: float | None = None
) -> bool:
    """After the automatic retry job_id is queued: batch\\start.flag
    (``batch``), so the Viewer records it when its batch has ended before
    the retry was in the queue (a batch that is not Watch ends a second after
    its queue is empty). Only when all of these hold: no stop.flag, no
    start.flag, a live Viewer that is idle or in cooldown
    (viewer_handing_off), and the retry is the only .ini in queue\\ (with
    others there, the batch that runs takes it by itself, or a person just
    cancelled and nothing should start). True when written."""
    if dirs["stop"].exists() or dirs["start"].exists():
        return False
    if viewer_handing_off(dirs, stale_seconds=stale_seconds, now=now) is None:
        return False
    if _queued_inis(dirs) != ["%s.ini" % job_id]:
        return False
    atomic_write_text(dirs["start"], START_FLAG_TEXT)
    return True


def _read_start_flag(dirs: dict[str, Path]) -> tuple[str, int] | None:
    """(its first word, lower case; its mtime in ns) or None when there is none."""
    try:
        raw = dirs["start"].read_bytes()
        stamp = dirs["start"].stat().st_mtime_ns
    except OSError:
        return None
    text = raw.decode("utf-8", errors="replace").lstrip("\ufeff").strip().lower()
    return text.split()[0] if text.split() else "", stamp


def _start_flag_stamp(dirs: dict[str, Path]) -> int | None:
    try:
        return dirs["start"].stat().st_mtime_ns
    except OSError:
        return None


def _release_own_start_flag(dirs: dict[str, Path], state: dict, reason: str, log=print) -> bool:
    """Take back the start.flag this batch wrote for its retry (under the
    batch's lock): deleted only while it still says ``batch`` and is the
    very file written (same mtime); a ``watch`` or a person's own is left.
    With no mtime kept (the flag was gone before it could be stamped, or an
    older state), nothing proves the file there is the one written: a
    ``batch`` start.flag MIRAI or a person wrote since is left. The batch's
    start_flag_job_id is cleared either way. True when deleted."""
    job_id = state.get("start_flag_job_id")
    if not job_id:
        return False
    removed = False
    current = _read_start_flag(dirs)
    written = state.get("start_flag_mtime_ns")
    if current is not None and current[0] == "batch" and written is not None and written == current[1]:
        try:
            dirs["start"].unlink()
            removed = True
        except FileNotFoundError:
            pass
        except OSError as exc:
            log("%s  收回 start.flag 失敗（%s），下一輪再試" % (job_id, exc))
            return False
    state["start_flag_job_id"] = None
    state["start_flag_mtime_ns"] = None
    state["start_flag_released_at"] = now_iso()
    state["start_flag_release_reason"] = reason
    if removed:
        log("%s  已收回 Python 寫的 start.flag（%s）" % (job_id, START_FLAG_RELEASE_TEXT.get(reason, reason)))
    return removed


START_FLAG_RELEASE_TEXT = {
    "result": "第 2 次已有結果",
    "left_queue": "第 2 次已離開 queue",
    "stop_flag": "stop.flag 在",
    "viewer_gone": "Viewer 已不在",
}


def _start_flag_release_reason(dirs: dict[str, Path], state: dict, job_id: str) -> str | None:
    if dirs["stop"].exists():
        return "stop_flag"
    job = (state.get("jobs") or {}).get(job_id) or {}
    if job.get("processed_result") or (dirs["done"] / ("%s.result.json" % job_id)).exists():
        return "result"
    if not (dirs["queue"] / ("%s.ini" % job_id)).exists():
        return "left_queue"
    heartbeat = read_heartbeat(dirs)
    if heartbeat is None or not lock_mod._pid_alive(int(heartbeat["pid"])):
        return "viewer_gone"
    return None


def release_stale_start_flag(dirs: dict[str, Path], *, log=print) -> list[str]:
    """Every pass (and on stop): the start.flag Python wrote for a retry,
    once that retry has its result or left queue\\, stop.flag is there, or
    the Viewer is gone, so it never starts a batch a person stopped. Only
    while a start.flag that says ``batch`` is there. A batch that kept no
    mtime has its start_flag_job_id cleared but takes nothing back. Returns
    the batches whose flag was taken back (deleted)."""
    current = _read_start_flag(dirs)
    if current is None or current[0] != "batch":
        return []
    released = []
    for listed in list_states(dirs):
        job_id = listed.get("start_flag_job_id")
        if not job_id or listed.get("start_flag_mtime_ns") not in (None, current[1]):
            continue
        if _start_flag_release_reason(dirs, listed, str(job_id)) is None:
            continue
        batch_id = str(listed["batch_id"])
        removed = False
        try:
            with batch_lock(dirs, batch_id, timeout=WATCHDOG_LOCK_TIMEOUT):
                state = load_state(dirs, batch_id)
                if state is None or state.get("start_flag_job_id") != job_id:
                    continue
                reason = _start_flag_release_reason(dirs, state, str(job_id))
                if reason is None:
                    continue
                removed = _release_own_start_flag(dirs, state, reason, log)
                save_state(dirs, state)
        except (LockError, BatchError):
            continue
        if removed:
            released.append(batch_id)
    return released


def _apply_breaker(dirs: dict[str, Path], state: dict, job: dict, result: dict, fields: dict) -> list[str]:
    """The Python breaker over one processed result (under the batch's lock).

    An ok take resets ``consecutive_failures``; a failure that is not a
    cancel adds one, except MSFS_RETRY_EXEMPT_KINDS (the Viewer's backoff
    after MSFS comes back; it counts them itself). A failed attempt 2 or
    later (not of those kinds) is ``poisoned``: never retried by itself
    again. A halted batch whose stop.flag a person cleared counts from
    nothing again. Three failures in a row, or disk_low /
    addon_blocked / frame_generation (or ChasePlane), halt the batch: no more
    automatic retries, and batch\\stop.flag (``python_circuit_breaker``) when
    there is none yet. Returns what to add to the notification."""
    notes: list[str] = []
    if state.get("halted") and not dirs["stop"].exists():
        # A person cleared stop.flag (by hand or `stop --clear`) and the batch
        # records again: three more in a row, not one, halt it again.
        _clear_breaker(state)
    if fields.get("status") != "failed":
        state["consecutive_failures"] = 0
        return notes
    kind = fields.get("failure_kind")
    if result.get("cancelled") or kind == "cancelled":
        return notes
    if kind in MSFS_RETRY_EXEMPT_KINDS and not fields.get("chaseplane_blocked"):
        # The Viewer's own MsfsReturn backoff counts these (after 6 tries):
        # no count, not poisoned, still at most one automatic retry.
        attempt = int(job.get("attempt") or 1)
        if attempt >= 2:
            notes.append("第 %d 次仍失敗（MSFS 回來時的等待，不計入熔斷），不再自動重錄" % attempt)
        return notes
    count = int(state.get("consecutive_failures") or 0) + 1
    state["consecutive_failures"] = count
    attempt = int(job.get("attempt") or 1)
    if attempt >= 2:
        job["poisoned"] = True
        label = str(job.get("label") or job.get("job_id") or "")
        poisoned = list(state.get("poisoned_labels") or [])
        if label and label not in poisoned:
            poisoned.append(label)
        state["poisoned_labels"] = poisoned
        notes.append("第 %d 次仍失敗，不再自動重錄" % attempt)
    halt = None
    if kind in HALT_FAILURE_KINDS:
        halt = kind
    elif fields.get("chaseplane_blocked"):
        halt = "addon_blocked"
    elif count >= CONSECUTIVE_FAILURE_LIMIT:
        halt = "consecutive_failures"
    if halt:
        wrote = write_stop_flag_once(dirs, PYTHON_BREAKER_REASON)
        if not state.get("halted"):
            # Said once, when it halts; later failures of the halted batch only count.
            state["halted"] = True
            state["halted_at"] = now_iso()
            state["halted_reason"] = halt
            why = "連續 %d 段失敗" % count if halt == "consecutive_failures" else failure_kind_label(halt)
            notes.append("批次已熔斷（%s）%s" % (why, "，已寫入 stop.flag" if wrote else "，stop.flag 已存在"))
    return notes


def _auto_retry_wanted(dirs: dict[str, Path], state: dict, job: dict, auto_retry: bool) -> bool:
    """One automatic rerecord of a first attempt that failed for a reason
    outside the job (RECOVERABLE_FAILURE_KINDS), never once the label had
    its one, the job is poisoned or decided, stop.flag is there or the batch
    halted."""
    if not auto_retry or job.get("status") != "failed":
        return False
    if job.get("failure_kind") not in RECOVERABLE_FAILURE_KINDS:
        return False
    if job.get("poisoned") or job.get("next_job_id") or int(job.get("attempt") or 1) != 1:
        return False
    label = str(job.get("label") or job.get("job_id") or "")
    if int((state.get("auto_retry_count") or {}).get(label) or 0) >= AUTO_RETRY_LIMIT:
        return False
    if dirs["stop"].exists() or state.get("halted"):
        return False
    return True


def _commit_job_result(
    dirs: dict[str, Path],
    *,
    batch_id: str,
    job_id: str,
    result: dict,
    fields: dict,
    notify_event: str,
    log,
    auto_retry: bool = True,
    viewer_stale_seconds: float = 60.0,
) -> str:
    from .mirai import write_batch_complete_notify, write_job_notify

    with batch_lock(dirs, batch_id):
        state = load_state(dirs, batch_id)
        if state is None:
            state = _empty_state(batch_id)
        job = _job_from_result(state, result)
        if job.get("processed_result") and job.get("status") in TERMINAL_JOB:
            return "skipped"
        keep_decision = job.get("status") in DECISION_JOB
        merged = dict(fields)
        merged.setdefault("failure_kind", None)
        if keep_decision:
            merged["status"] = job.get("status")
        _mark_job(job, **merged)
        if state.get("start_flag_job_id") == job_id:
            # The retry start.flag was written for has its result: take the flag back.
            _release_own_start_flag(dirs, state, "result", log)
        notes = _apply_breaker(dirs, state, job, result, fields)
        retry = _auto_retry_wanted(dirs, state, job, auto_retry)
        if retry:
            # Only a first attempt is retried, so the next is attempt 2.
            notes.append("已自動排第 %d 次重錄" % (int(job.get("attempt") or 1) + 1))
        verdict = str(job.get("verdict") or "FAIL")
        summary = str(job.get("summary") or "")
        if notes:
            summary = "%s（%s）" % (summary, "；".join(notes)) if summary else "；".join(notes)
        # The notification before the retry: the retry saves the state, and a
        # state saved with this job processed must already have its notify.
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
        if retry:
            label = str(job.get("label") or job_id)
            # Counted first: a retry that cannot be queued is not tried again.
            counts = dict(state.get("auto_retry_count") or {})
            counts[label] = int(counts.get(label) or 0) + 1
            state["auto_retry_count"] = counts
            try:
                queued = _enqueue_rerecord_locked(dirs, state, batch_id, job_id, overrides=None, force=False, by=AUTO_RETRY_BY)
            except BatchError as exc:
                log("%s  自動重錄沒排成：%s" % (job_id, exc))
            else:
                job["auto_retry_job_id"] = queued["new_job_id"]
                log("%s  自動重錄：%s" % (job_id, queued["new_job_id"]))
                new_job_id = queued["new_job_id"]
                try:
                    if request_viewer_batch(dirs, new_job_id, stale_seconds=viewer_stale_seconds):
                        job["auto_retry_start_flag"] = True
                        state["start_flag_job_id"] = new_job_id
                        state["start_flag_mtime_ns"] = _start_flag_stamp(dirs)
                        state["start_flag_written_at"] = now_iso()
                        log("%s  已寫 start.flag，Viewer 閒下來會接著錄 %s" % (job_id, new_job_id))
                except OSError as exc:
                    # The retry is queued and the state is saved below either way.
                    log("%s  start.flag 沒寫成（%s）；%s 留在 queue，下次開始批次時會錄" % (job_id, exc, new_job_id))
        complete = None
        if batch_has_all_results(state):
            complete = write_batch_complete_notify(dirs, state)
            state["status"] = "complete"
        else:
            state["status"] = "running"
        save_state(dirs, state)
    clear_wait(dirs, job_id)
    log("%s  %s" % (job_id, fields.get("summary") or ""))
    for note in notes:
        log("%s  %s" % (job_id, note))
    if complete and complete.get("summary_md"):
        log("批次 %s 全部出結果，總表：%s" % (batch_id, complete["summary_md"]))
    return "processed"


def process_result_file(
    result_path: Path,
    *,
    motion_dir: str | Path | None = None,
    config_path: str | Path | None = None,
    stable_seconds: float = 1.0,
    log=print,
    auto_retry: bool = True,
) -> str:
    """Process one result file.

    Returns: processed, skipped, pending, or ignored.
    """
    dirs = ensure_batch_dirs(motion_dir)
    limits = _watch_limits(config_path)
    wait_limit = float(limits["take_wait_seconds"])
    retry_limit = int(limits["analyze_retry_limit"])
    viewer_stale = float(limits["viewer_stale_seconds"])
    if not result_path.is_file():
        return "ignored"
    if not file_stable(result_path, stable_seconds):
        return "pending"

    try:
        stem = result_filename_stem(result_path)
        stem = assert_safe_id(stem, "result 檔名")
    except BatchError as exc:
        log("略過不安全的結果檔名：%s（%s）" % (result_path.name, exc))
        return "ignored"

    result = read_json_object(result_path)
    if result is None:
        log("略過無法讀取的結果檔：%s" % result_path.name)
        return "ignored"

    raw_job = str(result.get("job_id") or "").strip()
    if not raw_job:
        log("結果檔缺少 job_id：%s" % result_path.name)
        return "ignored"
    try:
        job_id = assert_safe_id(raw_job, "job_id")
    except BatchError as exc:
        log("略過不安全的 job_id：%s（%s）" % (raw_job, exc))
        return "ignored"
    if job_id != stem:
        log("略過 job_id 與檔名不符的結果檔：%s（job_id=%s）" % (result_path.name, job_id))
        return "ignored"

    raw_batch = str(result.get("batch_id") or "").strip()
    batch_id = None
    if raw_batch:
        try:
            batch_id = assert_safe_id(raw_batch, "batch_id")
        except BatchError as exc:
            log("略過不安全的 batch_id：%s（%s）" % (raw_batch, exc))
            return "ignored"

    if batch_id:
        state = load_state(dirs, batch_id)
    else:
        state, _job = find_job_record(dirs, job_id)
        if state:
            batch_id = str(state.get("batch_id"))
    if not batch_id:
        batch_id = "batch-unknown"
    if state is None:
        state = load_state(dirs, batch_id)
    job = (state or {}).get("jobs", {}).get(job_id) if state else None
    if job and job.get("processed_result") and job.get("status") in TERMINAL_JOB:
        return "skipped"

    motion_root = dirs["motion"]
    ok = bool(result.get("ok")) and not bool(result.get("cancelled"))
    take_json = None
    failed_path = None
    # Failures found here (paths, take files) keep the Viewer's failure_kind
    # when it gave one; a take that recorded has none.
    result_kind = failure_kind_of(result)

    try:
        if result.get("take_json"):
            take_json = resolve_inside_motion(str(result.get("take_json")), motion_root)
        elif ok and result.get("take_stem"):
            stem_name = str(result.get("take_stem"))
            if Path(stem_name).name != stem_name:
                raise BatchError("take_stem 含路徑：%s" % stem_name)
            take_json = resolve_inside_motion(stem_name + ".json", motion_root)
        if result.get("failed_json"):
            failed_path = resolve_inside_motion(str(result.get("failed_json")), motion_root)
    except BatchError as exc:
        fields = _fail_fields("路徑超出 motion 目錄：%s" % exc, result_path, None, failure_kind=result_kind)
        return _commit_job_result(
            dirs,
            batch_id=batch_id,
            job_id=job_id,
            result=result,
            fields=fields,
            notify_event="take_failed",
            log=log,
            auto_retry=auto_retry,
            viewer_stale_seconds=viewer_stale,
        )

    if take_json is not None:
        for sibling in _take_paths(take_json):
            if sibling.exists() and not path_inside(sibling, motion_root):
                fields = _fail_fields("take 路徑超出 motion 目錄", result_path, None, failure_kind=result_kind)
                return _commit_job_result(
                    dirs,
                    batch_id=batch_id,
                    job_id=job_id,
                    result=result,
                    fields=fields,
                    notify_event="take_failed",
                    log=log,
                    auto_retry=auto_retry,
                    viewer_stale_seconds=viewer_stale,
                )

    if ok:
        missing = take_json is None or not take_json.is_file() or not _trio_ready(take_json)
        if missing:
            wait = _note_wait(dirs, job_id, "take-missing")
            if _wait_expired(wait, wait_limit):
                fields = _fail_fields("take 檔案逾時仍未出現", result_path, None)
                return _commit_job_result(
                    dirs,
                    batch_id=batch_id,
                    job_id=job_id,
                    result=result,
                    fields=fields,
                    notify_event="take_failed",
                    log=log,
                    auto_retry=auto_retry,
                    viewer_stale_seconds=viewer_stale,
                )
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
        outside = _take_media_outside(take_json, motion_root)
        if outside:
            fields = _fail_fields("take JSON 指向 motion 目錄外的檔案：%s" % outside, result_path, None)
            return _commit_job_result(
                dirs,
                batch_id=batch_id,
                job_id=job_id,
                result=result,
                fields=fields,
                notify_event="take_failed",
                log=log,
                auto_retry=auto_retry,
                viewer_stale_seconds=viewer_stale,
            )
        try:
            report = analyze_take(
                take_json,
                config_path=config_path,
                require_complete=True,
            )
        except IncompleteTake as exc:
            wait = _note_wait(dirs, job_id, "take-incomplete")
            log("%s  take 還在寫：%s" % (job_id, exc))
            if _wait_expired(wait, wait_limit):
                fields = _fail_fields("take 檔案逾時仍未完成：%s" % exc, result_path, None)
                return _commit_job_result(
                    dirs,
                    batch_id=batch_id,
                    job_id=job_id,
                    result=result,
                    fields=fields,
                    notify_event="take_failed",
                    log=log,
                    auto_retry=auto_retry,
                    viewer_stale_seconds=viewer_stale,
                )
            return "pending"
        except TakeError as exc:
            fields = _fail_fields("分析失敗：%s" % exc, result_path, None)
            return _commit_job_result(
                dirs,
                batch_id=batch_id,
                job_id=job_id,
                result=result,
                fields=fields,
                notify_event="take_failed",
                log=log,
                auto_retry=auto_retry,
                viewer_stale_seconds=viewer_stale,
            )
        except Exception as exc:  # noqa: BLE001 — retry, then fail instead of hanging
            wait = _note_wait(dirs, job_id, "analyze-error")
            wait["retries"] = int(wait.get("retries") or 0) + 1
            save_wait(dirs, job_id, wait)
            log("%s  分析例外：%s" % (job_id, exc))
            if wait["retries"] >= retry_limit or _wait_expired(wait, wait_limit):
                fields = _fail_fields("分析重複失敗：%s" % exc, result_path, None)
                return _commit_job_result(
                    dirs,
                    batch_id=batch_id,
                    job_id=job_id,
                    result=result,
                    fields=fields,
                    notify_event="take_failed",
                    log=log,
                    auto_retry=auto_retry,
                    viewer_stale_seconds=viewer_stale,
                )
            return "pending"
        contact = _contact_for_notify(Path(report["contact"]) if report.get("contact") else None)
        fields = {
            "status": "done_analyzed",
            "verdict": str(report.get("verdict") or "FAIL"),
            "summary": str(report.get("summary") or report.get("verdict") or "FAIL"),
            "take_json": _abs_or_none(take_json),
            "report_json": _abs_or_none(report.get("report_json")),
            "report_md": _abs_or_none(report.get("report_md")),
            "contact_jpg": contact,
            "result_json": str(result_path.resolve()),
            "processed_result": True,
            "failed_json": None,
            "failure_kind": None,
        }
        return _commit_job_result(
            dirs,
            batch_id=batch_id,
            job_id=job_id,
            result=result,
            fields=fields,
            notify_event="take_ready",
            log=log,
            auto_retry=auto_retry,
            viewer_stale_seconds=viewer_stale,
        )

    if failed_path is not None and failed_path.is_file() and not file_stable(failed_path, min(stable_seconds, 0.05)):
        return "pending"
    failed_file = failed_path if failed_path and failed_path.is_file() else None
    failed_data = read_json_object(failed_file) if failed_file else None
    summary = summarize_failed(result, failed_file)
    failed_json = _abs_or_none(failed_file) if failed_file else None
    fields = _fail_fields(
        summary,
        result_path,
        failed_json,
        failure_kind=failure_kind_of(result, failed_data),
        chaseplane=chaseplane_blocked(failed_data),
    )
    return _commit_job_result(
        dirs,
        batch_id=batch_id,
        job_id=job_id,
        result=result,
        fields=fields,
        notify_event="take_failed",
        log=log,
        auto_retry=auto_retry,
        viewer_stale_seconds=viewer_stale,
    )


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
    auto_retry: bool = True,
    watchdog: bool = True,
    alerts: bool = True,
) -> dict:
    """One pass of the watcher: the watchdog over running\\, the Viewer's
    alerts into the MIRAI outbox, then every done\\*.result.json. Neither
    of the first two ever stops the pass; what they could not do now is
    tried again next pass."""
    dirs = ensure_batch_dirs(motion_dir)
    limits = _watch_limits(config_path)
    wait = float(limits["stable_seconds"] if stable_seconds is None else stable_seconds)
    counts = {"processed": 0, "skipped": 0, "pending": 0, "ignored": 0, "errors": 0, "reaped": 0, "alerts": 0}
    if watchdog:
        try:
            counts["reaped"] = int(reap_stale_running(dirs=dirs, limits=limits, log=log).get("reaped") or 0)
        except KeyboardInterrupt:
            raise
        except Exception as exc:  # noqa: BLE001 — the watchdog must never stop the watcher
            counts["errors"] += 1
            log("看門狗本輪失敗：%s" % exc)
    if alerts:
        try:
            from .mirai import ingest_alerts

            counts["alerts"] = int(ingest_alerts(dirs, log=log).get("notified") or 0)
        except KeyboardInterrupt:
            raise
        except Exception as exc:  # noqa: BLE001 — a bad alert must not stop the results
            counts["errors"] += 1
            log("告警轉通知本輪失敗：%s" % exc)
    for path in iter_result_files(dirs):
        try:
            status = process_result_file(
                path,
                motion_dir=dirs["motion"],
                config_path=config_path,
                stable_seconds=wait,
                log=log,
                auto_retry=auto_retry,
            )
        except KeyboardInterrupt:
            raise
        except Exception as exc:  # noqa: BLE001 — one bad job must not stop the rest
            counts["errors"] += 1
            log("%s  處理失敗：%s" % (path.name, exc))
            continue
        counts[status] = counts.get(status, 0) + 1
    try:
        release_stale_start_flag(dirs, log=log)
    except KeyboardInterrupt:
        raise
    except Exception as exc:  # noqa: BLE001 — never stops the watcher; tried again next pass
        log("收回 start.flag 本輪失敗：%s" % exc)
    try:
        from .smoke import refresh_notify_summaries

        refresh_notify_summaries(dirs)
    except KeyboardInterrupt:
        raise
    except Exception as exc:  # noqa: BLE001 — the table is a convenience
        log("總表通知狀態更新失敗：%s" % exc)
    return counts


def watch_batch(
    *,
    motion_dir: str | Path | None = None,
    config_path: str | Path | None = None,
    once: bool = False,
    log=print,
    auto_retry: bool = True,
) -> dict:
    limits = _watch_limits(config_path)
    poll = float(limits["poll_seconds"])
    once_timeout = float(limits["once_timeout_seconds"])
    dirs = ensure_batch_dirs(motion_dir)
    log("監看批次結果 %s" % dirs["done"])
    started = time.time()
    last = {"processed": 0, "skipped": 0, "pending": 0, "ignored": 0, "errors": 0, "reaped": 0, "alerts": 0}
    while True:
        try:
            last = process_pending(
                motion_dir=dirs["motion"],
                config_path=config_path,
                log=log,
                auto_retry=auto_retry,
            )
        except KeyboardInterrupt:
            raise
        except Exception as exc:  # noqa: BLE001 — never crash the watcher
            log("本輪監看失敗：%s" % exc)
            last = {"processed": 0, "skipped": 0, "pending": 1, "ignored": 0, "errors": 1, "reaped": 0, "alerts": 0}
        if once:
            if last.get("pending", 0) == 0 or (time.time() - started) >= once_timeout:
                return last
            time.sleep(poll)
            continue
        time.sleep(poll)


# --- the Python watchdog over batch\\running\\ -----------------------------------------


def read_json_lenient(path: Path) -> dict | None:
    """A JSON object, or None: missing, half-written, not UTF-8 (a BOM is
    allowed), not JSON, or not an object. Never raises."""
    try:
        raw = path.read_bytes()
    except OSError:
        return None
    try:
        data = json.loads(raw.decode("utf-8-sig"))
    except (ValueError, RecursionError):
        return None
    return data if isinstance(data, dict) else None


def read_heartbeat(dirs: dict[str, Path]) -> dict | None:
    """batch\\viewer.heartbeat.json when it names a pid and a state; else None."""
    data = read_json_lenient(dirs["root"] / HEARTBEAT_NAME)
    if not data:
        return None
    pid = data.get("pid")
    state = data.get("state")
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
        return None
    if not isinstance(state, str) or not state.strip():
        return None
    return data


def iso_epoch(text) -> float | None:
    """An ISO 8601 time (the Viewer writes local time with its offset) in
    seconds since the epoch; None when it is not one."""
    if not isinstance(text, str) or not text.strip():
        return None
    value = text.strip()
    if value.endswith("Z"):
        value = value[:-1] + "+00:00"
    try:
        stamp = datetime.fromisoformat(value)
    except ValueError:
        return None
    if stamp.tzinfo is None:
        stamp = stamp.astimezone()
    try:
        return stamp.timestamp()
    except (OverflowError, OSError, ValueError):
        return None


def viewer_not_on_job(heartbeat: dict | None, alive: bool, job_id: str, now: float, stale_seconds: float) -> str | None:
    """Why the Viewer is not recording job_id (None when it may be):
    no heartbeat or its pid is gone; it says idle / halted / standby / dialog; its
    heartbeat stopped (not idle or halted, updated_at older than
    stale_seconds); or it is busy with something else."""
    if heartbeat is None:
        return "沒有有效的 Viewer 心跳（viewer.heartbeat.json）"
    pid = int(heartbeat["pid"])
    if not alive:
        return "Viewer（pid %d）已經不在執行" % pid
    state = str(heartbeat.get("state") or "").strip().lower()
    if state in VIEWER_IDLE_STATES:
        return "Viewer 心跳是 %s，沒有在錄這段" % state
    updated = iso_epoch(heartbeat.get("updated_at"))
    if updated is None or now - updated > stale_seconds:
        return "Viewer 心跳超過 %d 秒沒有更新（%s）" % (int(stale_seconds), state or "?")
    if state in VIEWER_SETTLING_STATES:
        return None
    active = heartbeat.get("active_job_id")
    if state in VIEWER_WAITING_STATES and not active:
        return "Viewer 在 %s 等待中，沒有在錄這段（它錄到一半的工作會退回 queue）" % state
    if active != job_id:
        return "Viewer 正在 %s（%s），不是這段" % (state or "?", active or "沒有錄影")
    return None


def viewer_recording(heartbeat: dict | None, alive: bool, job_id: str, now: float, stale_seconds: float) -> bool:
    """The heartbeat says, fresh and from a live pid, that it records job_id."""
    if heartbeat is None or not alive:
        return False
    if str(heartbeat.get("state") or "").strip().lower() != "recording" or heartbeat.get("active_job_id") != job_id:
        return False
    updated = iso_epoch(heartbeat.get("updated_at"))
    return updated is not None and now - updated <= stale_seconds


def running_track_path(dirs: dict[str, Path], job_id: str) -> Path:
    return dirs["pending"] / ("%s.running.json" % assert_safe_id(job_id, "job_id"))


def _forget_running(dirs: dict[str, Path], job_id: str) -> None:
    try:
        running_track_path(dirs, job_id).unlink()
    except (OSError, BatchError):
        pass


def _move_running_to_done(dirs: dict[str, Path], job_id: str) -> bool:
    """running\\<id>.ini -> done\\<id>.ini, as the Viewer's complete_job does.
    False when it was no longer there (the Viewer moved it first)."""
    src = dirs["running"] / ("%s.ini" % job_id)
    try:
        os.replace(src, dirs["done"] / src.name)
    except FileNotFoundError:
        return False
    except OSError as exc:
        raise BatchError("搬不動 %s：%s" % (src.name, exc)) from exc
    return True


def _running_job_fields(dirs: dict[str, Path], path: Path, job_id: str) -> dict:
    """batch_id, label and attempt of a job in running\\: from its INI, else the state."""
    section: dict = {}
    try:
        section = read_job_ini(path)["job"]
    except (BatchError, configparser.Error, UnicodeDecodeError):
        section = {}
    batch_id = None
    raw = str(section.get("batch_id") or "").strip()
    if raw:
        try:
            batch_id = assert_safe_id(raw, "batch_id")
        except BatchError:
            batch_id = None
    record = None
    if batch_id is None:
        state, record = find_job_record(dirs, job_id)
        if state:
            batch_id = str(state.get("batch_id"))
    label = str(section.get("label") or (record or {}).get("label") or job_id).strip() or job_id
    try:
        attempt = int(str(section.get("attempt") or (record or {}).get("attempt") or 1).strip())
    except ValueError:
        attempt = 1
    attempt = attempt if 0 < attempt < 1000 else 1
    return {"batch_id": batch_id, "label": label, "attempt": attempt}


def _reap_one(
    dirs: dict[str, Path],
    path: Path,
    job_id: str,
    *,
    heartbeat: dict | None,
    alive: bool,
    limits: dict,
    now: float,
    log,
) -> str:
    """Look at one running\\<job_id>.ini (under its batch's lock). Returns
    waiting, alive, moved, gone or reaped."""
    fields = _running_job_fields(dirs, path, job_id)
    lock_batch = fields["batch_id"] or "batch-unknown"
    grace = float(limits["running_grace_seconds"])
    with batch_lock(dirs, lock_batch, timeout=WATCHDOG_LOCK_TIMEOUT):
        if not path.is_file():
            _forget_running(dirs, job_id)
            return "gone"
        track_path = running_track_path(dirs, job_id)
        track = read_json_lenient(track_path) or {}
        try:
            first_seen = float(track.get("first_seen") or 0)
        except (TypeError, ValueError):
            first_seen = 0.0
        if not first_seen or not math.isfinite(first_seen) or first_seen > now:
            # A queue file keeps its mtime when it is moved, so the time a job
            # went into running\\ is the time the watchdog first saw it there.
            first_seen = now
            track = {"schema": 1, "job_id": job_id, "first_seen": now, "first_seen_iso": now_iso()}
        age = now - first_seen
        result_path = dirs["done"] / ("%s.result.json" % job_id)
        if age < grace:
            atomic_write_json(track_path, track)
            return "waiting"
        if result_path.is_file():
            # The result is in: only the INI was left behind.
            _move_running_to_done(dirs, job_id)
            _forget_running(dirs, job_id)
            log("%s  running 裡多留的 .ini 已移到 done（結果已在）" % job_id)
            return "moved"
        reason = None
        timeout = float(limits["running_job_timeout_seconds"])
        if viewer_recording(heartbeat, alive, job_id, now, float(limits["viewer_stale_seconds"])):
            # The Viewer says, fresh, that it records this very job: a long
            # take (up to 1800 pictures, each confirmed) is given longer.
            timeout = max(timeout, float(limits.get("recording_job_timeout_seconds", 3600.0)))
        if age >= timeout:
            reason = "在 running 超過 %d 秒" % int(timeout)
        else:
            suspect = viewer_not_on_job(heartbeat, alive, job_id, now, float(limits["viewer_stale_seconds"]))
            if suspect:
                try:
                    since = float(track.get("suspect_since") or 0)
                except (TypeError, ValueError):
                    since = 0.0
                if not since or since > now:
                    since = now
                    track["suspect_since"] = now
                track["suspect_reason"] = suspect
                # Seen for a whole grace, not one read in passing.
                if now - since >= grace:
                    reason = suspect
            else:
                track.pop("suspect_since", None)
                track.pop("suspect_reason", None)
        if reason is None:
            atomic_write_json(track_path, track)
            return "alive"
        moved = _move_running_to_done(dirs, job_id)
        if result_path.is_file() or not moved:
            # The Viewer finished it (or is finishing it) after all.
            _forget_running(dirs, job_id)
            return "gone"
        atomic_write_json(
            result_path,
            {
                "schema": 1,
                "job_id": job_id,
                "batch_id": fields["batch_id"],
                "label": fields["label"],
                "attempt": fields["attempt"],
                "ok": False,
                "cancelled": False,
                "failure_kind": "viewer_gone",
                "started_at": track.get("first_seen_iso"),
                "finished_at": now_iso(),
                "take_stem": None,
                "take_json": None,
                "failed_json": None,
                "summary": VIEWER_GONE_SUMMARY,
                "reaped_by": "python-watchdog",
                "reap_reason": reason,
            },
        )
        _forget_running(dirs, job_id)
    log("%s  Python 看門狗收尾（%s）：%s" % (job_id, reason, VIEWER_GONE_SUMMARY))
    return "reaped"


def reap_stale_running(
    *,
    motion_dir: str | Path | None = None,
    config_path: str | Path | None = None,
    dirs: dict[str, Path] | None = None,
    limits: dict | None = None,
    log=print,
    now: float | None = None,
) -> dict:
    """The Python watchdog: wrap up jobs the Viewer left in running\\.

    Each running\\<job_id>.ini is looked at from running_grace_seconds
    after the watchdog first saw it. One whose result is already in done\\
    only has its INI moved. One is reaped when the Viewer is not on it for a
    whole grace (viewer_not_on_job: no heartbeat or its pid is gone; idle,
    halted or standby; heartbeat stale past viewer_stale_seconds; busy with
    another job), or it has been in running\\ for running_job_timeout_seconds:
    its INI goes to done\\ first, as the Viewer's complete_job, and when no
    result came meanwhile a viewer_gone result is written, which the same
    pass then processes (analysis, the automatic retry, MIRAI). A batch
    whose lock is busy is left to the next pass."""
    dirs = dirs or ensure_batch_dirs(motion_dir)
    limits = limits or _watch_limits(config_path)
    now = time.time() if now is None else float(now)
    counts = {"waiting": 0, "alive": 0, "moved": 0, "gone": 0, "reaped": 0, "busy": 0, "errors": 0}
    running = sorted(dirs["running"].glob("*.ini")) if dirs["running"].is_dir() else []
    heartbeat = read_heartbeat(dirs) if running else None
    alive = bool(heartbeat) and lock_mod._pid_alive(int(heartbeat["pid"]))
    seen = set()
    for path in running:
        try:
            job_id = assert_safe_id(path.name[: -len(".ini")], "job_id")
        except BatchError as exc:
            log("看門狗略過不安全的檔名：%s（%s）" % (path.name, exc))
            continue
        seen.add(job_id)
        try:
            outcome = _reap_one(dirs, path, job_id, heartbeat=heartbeat, alive=alive, limits=limits, now=now, log=log)
        except LockError:
            counts["busy"] += 1
            continue
        except KeyboardInterrupt:
            raise
        except Exception as exc:  # noqa: BLE001 — one job must not stop the others
            counts["errors"] += 1
            log("%s  看門狗處理失敗：%s" % (job_id, exc))
            continue
        counts[outcome] = counts.get(outcome, 0) + 1
    # Forget the jobs that left running\\.
    if dirs["pending"].is_dir():
        for track in dirs["pending"].glob("*.running.json"):
            if track.name[: -len(".running.json")] not in seen:
                try:
                    track.unlink()
                except OSError:
                    pass
    return counts


def _write_rerecord_ini(dirs: dict[str, Path], job: dict, new_job: dict) -> Path:
    queue_path = dirs["queue"] / ("%s.ini" % new_job["job_id"])
    if queue_path.is_file() or find_job_ini(dirs, new_job["job_id"]):
        existing = find_job_ini(dirs, new_job["job_id"])
        return existing or queue_path
    write_job_ini(
        queue_path,
        job_ini_text(
            job_id=new_job["job_id"],
            batch_id=str(new_job.get("batch_id") or job.get("batch_id") or ""),
            label=str(new_job.get("label") or job.get("label") or new_job["job_id"]),
            attempt=int(new_job.get("attempt") or 1),
            motion=dict(new_job.get("motion") or {}),
            parent_job_id=job.get("job_id"),
        ),
    )
    return queue_path


def enqueue_rerecord(
    *,
    motion_dir: str | Path | None = None,
    job_id: str,
    overrides: dict[str, str] | None = None,
    force: bool = False,
    by: str | None = None,
) -> dict:
    dirs = ensure_batch_dirs(motion_dir)
    job_id = assert_safe_id(job_id, "job_id")
    state, job = find_job_record(dirs, job_id)
    if state is None or job is None:
        raise BatchError("找不到 job：%s" % job_id)
    batch_id = assert_safe_id(str(state["batch_id"]), "batch_id")

    with batch_lock(dirs, batch_id):
        state = load_state(dirs, batch_id)
        if state is None or job_id not in (state.get("jobs") or {}):
            raise BatchError("找不到 job：%s" % job_id)
        return _enqueue_rerecord_locked(dirs, state, batch_id, job_id, overrides=overrides, force=force, by=by)


def _enqueue_rerecord_locked(
    dirs: dict[str, Path],
    state: dict,
    batch_id: str,
    job_id: str,
    *,
    overrides: dict[str, str] | None,
    force: bool,
    by: str | None,
) -> dict:
    """enqueue_rerecord with the batch's lock held and its state loaded (the
    watcher's automatic retry calls it while it commits a result). Saves the
    state and writes the new job's queue INI."""
    job = state["jobs"][job_id]
    if job.get("next_job_id") and not force:
        next_id = job["next_job_id"]
        next_job = (state.get("jobs") or {}).get(next_id) or {}
        if next_job and not find_job_ini(dirs, next_id):
            next_job = dict(next_job)
            next_job["batch_id"] = batch_id
            _write_rerecord_ini(dirs, job, next_job)
        existing = find_job_ini(dirs, next_id)
        queue_path = dirs["queue"] / ("%s.ini" % next_id)
        return {
            "ok": True,
            "idempotent": True,
            "job_id": job_id,
            "decision": "rerecord",
            "new_job_id": next_id,
            "queue_ini": str((existing or queue_path).resolve()),
            "batch_id": batch_id,
            "attempt": int(next_job.get("attempt") or (int(job.get("attempt") or 1) + 1)),
        }

    ini_path = find_job_ini(dirs, job_id)
    motion = dict(job.get("motion") or {})
    label = job.get("label") or job_id
    if ini_path is not None:
        parsed = read_job_ini(ini_path)
        if parsed["motion"]:
            motion = dict(parsed["motion"])
        label = parsed["job"].get("label") or label
    # Laid over the job as the Viewer lays a job over polaris-cam.ini: a
    # mark goes with its _world, and a curve key replaces the whole curve.
    # Checked before anything is cancelled, so a refused rerecord leaves
    # the queue exactly as it was.
    motion = validate_motion(merge_motion(motion, overrides))

    if force:
        # Drop any earlier attempt that is still only queued, so the Viewer
        # records just the newest one. Refuses if one already started.
        cancel_queued_descendants(dirs, state, job_id)

    attempt = int(job.get("attempt") or 1) + 1
    index = int(job.get("index") or 1)
    while True:
        new_id = make_job_id(batch_id, index, label, attempt)
        if not job_id_taken(dirs, new_id) and new_id not in (state.get("jobs") or {}):
            break
        attempt += 1

    new_job = _new_job_record(
        job_id=new_id,
        label=label,
        attempt=attempt,
        index=index,
        motion=motion,
        parent_job_id=job_id,
    )
    if by:
        new_job["requested_by"] = str(by)
    state.setdefault("jobs", {})[new_id] = new_job
    state.setdefault("latest_by_label", {})[label] = new_id
    state["status"] = "running"
    state["complete_notified"] = False
    _mark_job(job, status="rerecord_requested", next_job_id=new_id)
    if by:
        job["rerecord_by"] = str(by)
    save_state(dirs, state)
    new_job = dict(new_job)
    new_job["batch_id"] = batch_id
    queue_path = _write_rerecord_ini(dirs, job, new_job)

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
        "by": by,
    }


def _descendant_ids(state: dict, job_id: str) -> list[str]:
    """Every job reachable from job_id through parent_job_id / next_job_id, nearest first."""
    jobs = state.get("jobs") or {}
    children: dict[str, list[str]] = {}
    for cid, rec in jobs.items():
        parent = (rec or {}).get("parent_job_id")
        if parent:
            children.setdefault(str(parent), []).append(cid)
    seen: list[str] = []
    stack = [job_id]
    while stack:
        current = stack.pop(0)
        linked = list(children.get(current, []))
        nxt = (jobs.get(current) or {}).get("next_job_id")
        if nxt and nxt not in linked:
            linked.append(str(nxt))
        for cid in linked:
            if cid != job_id and cid not in seen:
                seen.append(cid)
                stack.append(cid)
    return seen


def cancel_queued_descendants(dirs: dict[str, Path], state: dict, job_id: str) -> list[str]:
    """Remove the queue INI of every not-yet-started descendant and mark it cancelled.

    Refuses (before touching anything) if any descendant is already running or done.
    """
    jobs = state.setdefault("jobs", {})
    pending = []
    for cid in _descendant_ids(state, job_id):
        assert_safe_id(cid, "job_id")
        child = jobs.get(cid) or {}
        status = child.get("status")
        if status == "cancelled":
            continue
        if (dirs["running"] / ("%s.ini" % cid)).is_file() or (dirs["done"] / ("%s.ini" % cid)).is_file():
            raise BatchError("重錄 job 已開始或完成，不能改判：%s" % cid)
        if status not in {None, "queued"}:
            raise BatchError("重錄 job 已開始或完成，不能改判：%s" % cid)
        pending.append(cid)
    for cid in pending:
        queue_ini = dirs["queue"] / ("%s.ini" % cid)
        if queue_ini.is_file():
            queue_ini.unlink()
        child = jobs.get(cid)
        if child:
            _mark_job(child, status="cancelled")
            child["next_job_id"] = None
    return pending


def cancel_queued_child(dirs: dict[str, Path], parent_job: dict, state: dict) -> None:
    if not parent_job.get("next_job_id") and not _descendant_ids(state, parent_job["job_id"]):
        return
    cancel_queued_descendants(dirs, state, parent_job["job_id"])
    label = parent_job.get("label")
    if label:
        state.setdefault("latest_by_label", {})[label] = parent_job["job_id"]
    parent_job["next_job_id"] = None
