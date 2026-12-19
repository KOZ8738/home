# Polaris Cam MIRAI outbox, status query, and pass/rerecord decisions.
# Copyright (C) 2026 Polaris. GPL-3.0-only, like the Polaris Cam sources.

from __future__ import annotations

import os
import re
import time
from pathlib import Path

from . import lock as lock_mod
from .atomic import atomic_write_json, atomic_write_text, now_iso, read_json_object
from .batch import (
    VIEWER_DIALOG_STATE,
    BatchError,
    assert_ini_text,
    assert_safe_id,
    batch_has_all_results,
    batch_lock,
    cancel_queued_child,
    enqueue_rerecord,
    ensure_batch_dirs,
    failure_kind_label,
    find_job_record,
    latest_jobs,
    list_states,
    load_state,
    normalize_failure_kind,
    read_heartbeat,
    read_json_lenient,
    save_state,
    validate_motion,
    viewer_handing_off,
)
from .lock import ExclusiveLock, LockError

PASS_WORDS = {"pass", "ok", "過", "通過"}
RERECORD_WORDS = {"rerecord", "redo", "retry", "重錄"}

# What a job's notifications say in the table and batch-status.
NOTIFY_DELIVERED = "已送達"
NOTIFY_PENDING = "通知未送達"
NOTIFY_NONE = "未產生通知"

# The Viewer's batch\alerts\*.alert.json into the outbox (ingest_alerts), in
# the form HOMEAI's cam-notify.js takes: event take_ready / take_failed /
# batch_complete, verdict PASS / WARN / FAIL, job_id ^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$
# without "..", notification_id ^[A-Za-z0-9][A-Za-z0-9._:-]{0,4095}$.
ALERT_SOURCE = "viewer_alert"
ALERT_SUFFIX = ".alert.json"
ALERT_KIND_RE = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
ALERT_ID_MAX = 120
JOB_ID_MAX = 160
BATCH_ID_MAX = 160
SYSTEM_ALERT_BATCH = "system-alert"
# A file still bad after this long is moved to alerts\rejected\ (the Viewer
# writes .tmp and renames, so a bad one this old will not get better).
ALERT_BAD_AFTER_SECONDS = 60.0
ALERT_LOCK_TIMEOUT = 2.0
# Every alert is a system alert: event batch_complete, job_id null (so
# cam-notify.js never files it as the job's own message). The job it was
# about stays in alert_job_id and in the summary's words, after these.
ALERT_PREFIX = {
    "waiting_msfs": "【等待 MSFS 回來】",
    "paused_minimized": "【MSFS 視窗縮小暫停】",
    "paused_locked": "【Windows 鎖定暫停】",
    "paused_menu": "【MSFS 停在選單暫停】",
    "resumed": "【已恢復續錄】",
    "halted": "【批次已熔斷】",
    "batch_stopped": "【批次已停止】",
    "usercfg_missing": "【未找到 UserCfg.opt】",
}
# When the Viewer sent no message: what happened, in a few words.
ALERT_DEFAULT_TEXT = {
    "waiting_msfs": "MSFS 不在或還沒準備好，Viewer 等它回來再續錄",
    "paused_minimized": "MSFS 的視窗被最小化，Viewer 暫停等它還原",
    "paused_locked": "Windows 鎖定中，Viewer 暫停等解鎖",
    "paused_menu": "MSFS 停在暫停／ESC 選單，請在 MSFS 按「繼續」回到飛行畫面，回到後會自動從頭續錄這一段",
    "resumed": "Viewer 已恢復續錄",
    "halted": "連續失敗，批次已熔斷（batch\\stop.flag）",
    "batch_stopped": "批次已停止",
    "usercfg_missing": "找不到 MSFS 的 UserCfg.opt",
}
ALERT_VERDICT = {
    "waiting_msfs": "WARN",
    "paused_minimized": "WARN",
    "paused_locked": "WARN",
    "paused_menu": "WARN",
    "resumed": "PASS",
    "usercfg_missing": "WARN",
    "halted": "FAIL",
    "batch_stopped": "FAIL",
}
ALERT_LABEL_MAX = 80


def normalize_decision(raw: str) -> str:
    text = str(raw or "").strip()
    if not text:
        raise BatchError("缺少決策")
    lowered = text.lower()
    if text in PASS_WORDS or lowered in PASS_WORDS:
        return "pass"
    if text in RERECORD_WORDS or lowered in RERECORD_WORDS:
        return "rerecord"
    raise BatchError("無法辨識的決策：%s（可用 pass／過／通過 或 rerecord／重錄）" % raw)


def _notify_path(dirs: dict, name: str) -> Path:
    if "/" in name or "\\" in name or ".." in name:
        raise BatchError("通知檔名不合法：%s" % name)
    return dirs["outbox"] / name


def _existing_notify(path: Path) -> dict | None:
    data = read_json_object(path)
    if data and data.get("notification_id"):
        return data
    return None


def _one_line(text: str) -> str:
    return " ".join(str(text or "").replace("\r", " ").replace("\n", " ").split())


def write_job_notify(
    dirs: dict,
    *,
    event: str,
    state: dict,
    job: dict,
    verdict: str,
    summary: str,
    report_json: str | None,
    report_md: str | None,
    contact_jpg: str | None,
    failed_json: str | None,
) -> dict:
    job_id = assert_safe_id(str(job["job_id"]), "job_id")
    path = _notify_path(dirs, "%s.notify.json" % job_id)
    existing = _existing_notify(path)
    if existing:
        return existing
    label = job.get("label") or job_id
    attempt = int(job.get("attempt") or 1)
    if event == "take_failed":
        line = "「%s」第 %d 次錄影失敗：%s" % (label, attempt, _one_line(summary))
    else:
        line = "「%s」第 %d 次分析完成：%s" % (label, attempt, _one_line(summary))
    payload = {
        "schema": 1,
        "event": event,
        "notification_id": "notify-%s-%s" % (event, job_id),
        "batch_id": state.get("batch_id"),
        "job_id": job_id,
        "label": label,
        "attempt": attempt,
        "verdict": verdict,
        "summary": line,
        "report_json": report_json,
        "report_md": report_md,
        "contact_jpg": contact_jpg,
        "failed_json": failed_json,
        "created_at": now_iso(),
        "notified": False,
        "notified_at": None,
        "channel_message_id": None,
    }
    atomic_write_json(path, payload)
    return payload


def _worst_verdict(jobs: list[dict]) -> str:
    levels = [str(job.get("verdict") or "FAIL") for job in jobs]
    if any(v == "FAIL" for v in levels):
        return "FAIL"
    if any(v == "WARN" for v in levels):
        return "WARN"
    return "PASS"


def write_batch_complete_notify(dirs: dict, state: dict) -> dict | None:
    jobs = latest_jobs(state)
    if not jobs or not batch_has_all_results(state):
        return None
    batch_id = assert_safe_id(str(state["batch_id"]), "batch_id")
    latest_ids = sorted(job.get("job_id") for job in jobs)
    path = _notify_path(dirs, "batch-%s.complete.notify.json" % batch_id)
    existing = _existing_notify(path)
    if (
        existing
        and state.get("complete_notified")
        and list(state.get("complete_job_ids") or []) == latest_ids
    ):
        return existing
    if existing and list(state.get("complete_job_ids") or []) == latest_ids and existing.get("notified"):
        state["complete_notified"] = True
        return existing
    if existing and list(state.get("complete_job_ids") or []) == latest_ids:
        return existing

    counts = {"PASS": 0, "WARN": 0, "FAIL": 0}
    for job in jobs:
        verdict = str(job.get("verdict") or "FAIL")
        counts[verdict] = counts.get(verdict, 0) + 1
    verdict = _worst_verdict(jobs)
    summary = "批次 %s 已全部出結果：PASS %d、WARN %d、FAIL %d" % (
        batch_id,
        counts.get("PASS", 0),
        counts.get("WARN", 0),
        counts.get("FAIL", 0),
    )
    # The batch's table beside the notify (batch\reports\<batch_id>.summary.md
    # and .json). Optional fields: a table that cannot be written leaves them
    # null and the notify as it always was.
    table = {"summary_md": None, "summary_json": None, "summary_text": None}
    try:
        from .smoke import write_batch_summary

        written = write_batch_summary(dirs, state, batch_id)
        table = {"summary_md": written["summary_md"], "summary_json": written["summary_json"], "summary_text": written["text"]}
    except Exception:  # noqa: BLE001 — the notify must not depend on the table
        pass
    payload = {
        "schema": 1,
        "event": "batch_complete",
        "notification_id": "notify-batch_complete-%s-%s" % (batch_id, "-".join(latest_ids)),
        "batch_id": batch_id,
        "job_id": None,
        "label": None,
        "attempt": None,
        "verdict": verdict,
        "summary": summary,
        "report_json": None,
        "report_md": None,
        "contact_jpg": None,
        "failed_json": None,
        "created_at": now_iso(),
        "notified": False,
        "notified_at": None,
        "channel_message_id": None,
        "jobs": [
            {
                "job_id": job.get("job_id"),
                "label": job.get("label"),
                "attempt": job.get("attempt"),
                "status": job.get("status"),
                "verdict": job.get("verdict"),
            }
            for job in jobs
        ],
        **table,
    }
    atomic_write_json(path, payload)
    state["complete_notified"] = False
    state["complete_job_ids"] = latest_ids
    return payload


def iter_outbox(dirs: dict) -> list[tuple[Path, dict]]:
    folder = dirs["outbox"]
    if not folder.is_dir():
        return []
    items = []
    for path in folder.glob("*.notify.json"):
        data = read_json_lenient(path)
        if data:
            items.append((path, data))
    items.sort(key=lambda item: (item[1].get("created_at") or "", item[0].name))
    return items


def list_pending(motion_dir: str | Path | None = None) -> dict:
    dirs = ensure_batch_dirs(motion_dir)
    pending = []
    for path, data in iter_outbox(dirs):
        if data.get("notified") is False or data.get("notified") in (None, 0, "false"):
            row = dict(data)
            row["notify_json"] = str(path.resolve())
            pending.append(row)
    return {"ok": True, "count": len(pending), "notifications": pending}


def mark_notified(
    notification_id: str,
    *,
    message_id: str | None = None,
    motion_dir: str | Path | None = None,
) -> dict:
    dirs = ensure_batch_dirs(motion_dir)
    wanted = str(notification_id or "").strip()
    if not wanted:
        raise BatchError("缺少 notification_id")
    for path, data in iter_outbox(dirs):
        if str(data.get("notification_id") or "") != wanted:
            continue
        already = bool(data.get("notified"))
        if not already:
            data["notified"] = True
            data["notified_at"] = now_iso()
        if message_id:
            data["channel_message_id"] = str(message_id)
        elif "channel_message_id" not in data:
            data["channel_message_id"] = None
        atomic_write_json(path, data)
        # An alert in batch_complete's form is not the batch's completion.
        if data.get("event") == "batch_complete" and data.get("batch_id") and not is_alert_notify(data):
            batch_id = assert_safe_id(str(data["batch_id"]), "batch_id")
            with batch_lock(dirs, batch_id):
                state = load_state(dirs, batch_id)
                if state:
                    state["complete_notified"] = True
                    save_state(dirs, state)
        _refresh_summary_after_mark(dirs, data)
        return {
            "ok": True,
            "idempotent": already,
            "notification": data,
            "notify_json": str(path.resolve()),
        }
    raise BatchError("找不到 notification_id：%s" % wanted)


def _refresh_summary_after_mark(dirs: dict, data: dict) -> None:
    """The batch's table again once one of its notifications is sent, when
    there is one already (its 通知狀態 column)."""
    try:
        batch_id = assert_safe_id(str(data.get("batch_id") or ""), "batch_id")
        from .smoke import refresh_notify_summaries

        refresh_notify_summaries(dirs, batch_ids=[batch_id], force=True)
    except Exception:  # noqa: BLE001 — marking a notification sent must not fail on the table
        pass


def is_alert_notify(data: dict) -> bool:
    return data.get("source") == ALERT_SOURCE or bool(data.get("alert_id"))


# The kinds of notification a batch has: the jobs' own (take_ready /
# take_failed, job_id set), the batch's completion, and the Viewer's alerts.
NOTIFY_KINDS = ("jobs", "batch", "alerts")


def _empty_counts() -> dict:
    return {"total": 0, "delivered": 0, "pending": 0}


def notify_kind_of(data: dict) -> str:
    if is_alert_notify(data):
        return "alerts"
    job_id = data.get("job_id")
    return "jobs" if isinstance(job_id, str) and job_id else "batch"


def notify_index(dirs: dict) -> dict:
    """The outbox at a glance. by_job: a job's own notifications (an alert's
    alert_job_id is not one), each sent or not; by_label: the same for every
    attempt of a label in a batch; by_batch: how many there are, how many
    still wait, overall and for each of NOTIFY_KINDS."""
    by_job: dict[str, dict[str, bool]] = {}
    by_label: dict[tuple[str, str], dict[str, bool]] = {}
    by_batch: dict[str, dict] = {}
    for path, data in iter_outbox(dirs):
        sent = data.get("notified") is True
        key = path.name
        kind = notify_kind_of(data)
        batch_id = data.get("batch_id") if isinstance(data.get("batch_id"), str) else ""
        if kind == "jobs":
            by_job.setdefault(data["job_id"], {})[key] = sent
            label = data.get("label")
            if batch_id and isinstance(label, str) and label:
                by_label.setdefault((batch_id, label), {})[key] = sent
        if batch_id:
            bucket = by_batch.setdefault(batch_id, dict(_empty_counts(), **{name: _empty_counts() for name in NOTIFY_KINDS}))
            for counts in (bucket, bucket[kind]):
                counts["total"] += 1
                counts["delivered" if sent else "pending"] += 1
    return {"by_job": by_job, "by_label": by_label, "by_batch": by_batch}


def _status_of(flags) -> str:
    flags = list(flags)
    if not flags:
        return NOTIFY_NONE
    return NOTIFY_DELIVERED if all(flags) else NOTIFY_PENDING


def notify_status_of(index: dict, job_id: str | None) -> str:
    """One job's own notifications (alerts not counted)."""
    return _status_of(((index.get("by_job") or {}).get(str(job_id or "")) or {}).values())


def notify_status_of_label(index: dict, batch_id: str | None, label: str | None, job_ids=()) -> str:
    """Every attempt of a label: the notifications of each job_id given (all
    of the label's jobs) and any in the outbox with that batch and label.
    Alerts are not counted."""
    seen: dict[str, bool] = {}
    if batch_id and label:
        seen.update((index.get("by_label") or {}).get((str(batch_id), str(label))) or {})
    by_job = index.get("by_job") or {}
    for job_id in job_ids:
        seen.update(by_job.get(str(job_id or "")) or {})
    return _status_of(seen.values())


def notify_counts_of(index: dict, batch_id: str | None) -> dict:
    """All of a batch's notifications: total, delivered, pending."""
    bucket = (index.get("by_batch") or {}).get(str(batch_id or "")) or {}
    return {key: int(bucket.get(key) or 0) for key in ("total", "delivered", "pending")}


def notify_breakdown_of(index: dict, batch_id: str | None) -> dict:
    """notify_counts_of, and the same for each of NOTIFY_KINDS (jobs: the
    takes' own; batch: its completion; alerts: the Viewer's system alerts)."""
    bucket = (index.get("by_batch") or {}).get(str(batch_id or "")) or {}
    result = notify_counts_of(index, batch_id)
    for name in NOTIFY_KINDS:
        part = bucket.get(name) or {}
        result[name] = {key: int(part.get(key) or 0) for key in ("total", "delivered", "pending")}
    return result


def label_job_ids(state: dict | None) -> dict[str, list[str]]:
    """Each label's job_ids, every attempt, from a batch's state."""
    groups: dict[str, list[str]] = {}
    for job_id, job in ((state or {}).get("jobs") or {}).items():
        label = str(job.get("label") or job.get("job_id") or job_id)
        groups.setdefault(label, []).append(str(job.get("job_id") or job_id))
    return groups


def _public_job(job: dict) -> dict:
    return {
        "job_id": job.get("job_id"),
        "label": job.get("label"),
        "attempt": job.get("attempt"),
        "status": job.get("status"),
        "verdict": job.get("verdict"),
        "summary": job.get("summary"),
        "parent_job_id": job.get("parent_job_id"),
        "next_job_id": job.get("next_job_id"),
        "take_json": job.get("take_json"),
        "failed_json": job.get("failed_json"),
        "report_json": job.get("report_json"),
        "report_md": job.get("report_md"),
        "contact_jpg": job.get("contact_jpg"),
        "failure_kind": job.get("failure_kind"),
        "poisoned": bool(job.get("poisoned")),
        "updated_at": job.get("updated_at"),
    }


def batch_status(
    batch_id: str | None = None,
    *,
    motion_dir: str | Path | None = None,
) -> dict:
    dirs = ensure_batch_dirs(motion_dir)
    state = None
    if batch_id:
        batch_id = assert_safe_id(batch_id, "batch_id")
        state = load_state(dirs, batch_id)
        if state is None:
            raise BatchError("找不到 batch：%s" % batch_id)
    else:
        states = list_states(dirs)
        if not states:
            raise BatchError("尚無批次狀態")
        state = states[0]
    index = notify_index(dirs)
    groups = label_job_ids(state)

    def public(job: dict, *, every_attempt: bool = False) -> dict:
        row = _public_job(job)
        if every_attempt:
            label = str(job.get("label") or job.get("job_id") or "")
            row["notify_status"] = notify_status_of_label(index, state.get("batch_id"), label, groups.get(label) or [row.get("job_id")])
        else:
            row["notify_status"] = notify_status_of(index, row.get("job_id"))
        return row

    jobs = [public(job) for job in (state.get("jobs") or {}).values()]
    jobs.sort(key=lambda item: (item.get("label") or "", int(item.get("attempt") or 0), item.get("job_id") or ""))
    latest = []
    for job in latest_jobs(state):
        latest.append(public(job, every_attempt=True))
    latest.sort(key=lambda item: (item.get("label") or "", item.get("job_id") or ""))
    counts = {"queued": 0, "done_analyzed": 0, "failed": 0, "passed": 0, "rerecord_requested": 0, "cancelled": 0}
    for job in latest:
        status = job.get("status") or "queued"
        counts[status] = counts.get(status, 0) + 1
    return {
        "ok": True,
        "batch_id": state.get("batch_id"),
        "status": state.get("status"),
        "created_at": state.get("created_at"),
        "updated_at": state.get("updated_at"),
        "complete": batch_has_all_results(state),
        "counts": counts,
        "latest": latest,
        "jobs": jobs,
        "state_json": str((dirs["state"] / ("%s.json" % state["batch_id"])).resolve()),
        "halted": bool(state.get("halted")),
        "halted_reason": state.get("halted_reason"),
        "consecutive_failures": int(state.get("consecutive_failures") or 0),
        "poisoned_labels": list(state.get("poisoned_labels") or []),
        "notifications": notify_breakdown_of(index, state.get("batch_id")),
        "pending_notify_count": notify_counts_of(index, state.get("batch_id"))["pending"],
        "stop_flag": dirs["stop"].exists(),
    }


def parse_overrides(pairs: list[str] | None) -> dict[str, str]:
    overrides = {}
    for item in pairs or []:
        text = str(item)
        if "=" not in text:
            raise BatchError("override 必須是 key=val：%s" % item)
        key, value = text.split("=", 1)
        key = key.strip()
        if not key:
            raise BatchError("override 缺少鍵名：%s" % item)
        assert_ini_text(key, "override 鍵")
        assert_ini_text(value, "override 值")
        overrides[key] = value
    if overrides:
        # Each key alone here; what keys say together is checked once they are
        # laid over the job (enqueue_rerecord).
        # The values as validate_motion keeps them (stripped, numbers as
        # written), the same form a submitted job's [motion] is saved in.
        overrides = validate_motion(overrides, partial=True)
    return overrides


def _decision_payload(
    *,
    job_id: str,
    batch_id: str,
    decision: str,
    by: str | None,
    note: str | None,
    overrides: dict | None,
    force: bool,
    next_job_id: str | None,
) -> dict:
    return {
        "schema": 1,
        "job_id": job_id,
        "batch_id": batch_id,
        "decision": decision,
        "by": by,
        "note": note,
        "overrides": overrides or {},
        "force": bool(force),
        "decided_at": now_iso(),
        "next_job_id": next_job_id,
    }


# --- 重錄 from MIRAI (Discord): the Viewer told to start -------------------------------
# After decide(rerecord) has queued the new job, batch\start.flag (``batch``)
# when no stop.flag and no start.flag is there and a live Viewer is idle or in
# cooldown (viewer_handing_off), so a 重錄 from Discord records with no one at
# the PC. Other jobs may be queued: the batch it starts takes them too. Not
# Python's own retry flag: neither start_flag_job_id nor its mtime is kept, so
# _release_own_start_flag never takes this file back. A Viewer with a message
# box of its own open (heartbeat dialog, 0.3.14f1) takes no start.flag until it
# is closed: viewer_busy, with what to do.
MIRAI_START_FLAG_TEXT = "batch\n"
AUTO_START_REASONS = ("started", "stop_flag", "start_flag_exists", "viewer_busy", "viewer_not_running", "write_failed")
VIEWER_STOPPED_STATES = frozenset({"halted", "stopping"})


def _auto_start(started: bool, reason: str, message: str) -> dict:
    return {"auto_started": started, "auto_start_reason": reason, "auto_start_message": message}


def auto_start_rerecord(dirs: dict, new_job_id: str, *, stale_seconds: float = 60.0) -> dict:
    """batch\start.flag for a 重錄 MIRAI queued (new_job_id): auto_started,
    auto_start_reason (AUTO_START_REASONS) and auto_start_message, one plain
    sentence. A job no longer in queue\ (a repeated decide: the Viewer took
    it) is viewer_busy, and nothing is written."""
    if not (dirs["queue"] / ("%s.ini" % new_job_id)).is_file():
        return _auto_start(False, "viewer_busy", "這段重錄已經不在佇列裡（Viewer 已取走在錄或已錄完），不用再開始。")
    if dirs["stop"].exists():
        return _auto_start(
            False, "stop_flag", "已排入重錄，但 batch\\stop.flag 還在（批次先前被停止），沒有自動開始；處理好後刪掉 stop.flag 再開始批次。"
        )
    if dirs["start"].exists():
        return _auto_start(False, "start_flag_exists", "已排入重錄；batch\\start.flag 已經在，Viewer 讀到就會開始，沒有再寫一次。")
    heartbeat = read_heartbeat(dirs)
    if heartbeat is None or not lock_mod._pid_alive(int(heartbeat["pid"])):
        return _auto_start(False, "viewer_not_running", "已排入重錄，但 Polaris Cam Viewer 沒有在執行，沒有自動開始；開啟 Viewer 後按「開始批次」。")
    if viewer_handing_off(dirs, stale_seconds=stale_seconds) is None:
        state = str(heartbeat.get("state") or "").strip().lower() or "?"
        if state == "cooldown":
            return _auto_start(
                False, "viewer_not_running", "已排入重錄，但 Viewer 的心跳超過 %d 秒沒有更新，沒有自動開始；確認 Viewer 還有回應後按「開始批次」。" % int(stale_seconds)
            )
        if state == VIEWER_DIALOG_STATE:
            return _auto_start(
                False,
                "viewer_busy",
                "已排入重錄，但目前 Polaris Cam 開著確認視窗，沒有自動開始；關掉視窗後可再觸發，或請回電腦按「執行批次佇列」。",
            )
        if state in VIEWER_STOPPED_STATES:
            return _auto_start(False, "viewer_busy", "已排入重錄，但 Viewer 的批次已停下（%s），沒有自動開始；請在 Viewer 按「開始批次」。" % state)
        return _auto_start(False, "viewer_busy", "已排入重錄；Viewer 的批次正在進行（%s），會接著錄到這一段，不用另外開始。" % state)
    try:
        atomic_write_text(dirs["start"], MIRAI_START_FLAG_TEXT)
    except OSError as exc:
        return _auto_start(False, "write_failed", "已排入重錄，但 batch\\start.flag 寫不進去（%s），沒有自動開始；請在 Viewer 按「開始批次」。" % exc)
    return _auto_start(True, "started", "已排入重錄，Viewer 會自動開始錄這一段。")


def decide(
    job_id: str,
    decision: str,
    *,
    by: str | None = None,
    note: str | None = None,
    overrides: dict[str, str] | None = None,
    force: bool = False,
    motion_dir: str | Path | None = None,
) -> dict:
    dirs = ensure_batch_dirs(motion_dir)
    job_id = assert_safe_id(job_id, "job_id")
    choice = normalize_decision(decision)
    if by:
        assert_ini_text(by, "by")
    if note:
        assert_ini_text(note, "note")
    state, job = find_job_record(dirs, job_id)
    if state is None or job is None:
        raise BatchError("找不到 job：%s" % job_id)
    status = job.get("status")
    if status in {None, "queued", "running"}:
        raise BatchError("job 尚未出結果，不能決策：%s" % job_id)
    batch_id = assert_safe_id(str(state["batch_id"]), "batch_id")
    decision_path = dirs["decisions"] / ("%s.decision.json" % job_id)

    if choice == "rerecord":
        queued = enqueue_rerecord(
            motion_dir=dirs["motion"],
            job_id=job_id,
            overrides=overrides,
            force=force,
            by=by,
        )
        with batch_lock(dirs, batch_id):
            started = auto_start_rerecord(dirs, queued["new_job_id"])
            record = _decision_payload(
                job_id=job_id,
                batch_id=batch_id,
                decision="rerecord",
                by=by,
                note=note,
                overrides=overrides,
                force=force,
                next_job_id=queued["new_job_id"],
            )
            record.update(started)
            if not queued.get("idempotent") or not decision_path.is_file():
                atomic_write_json(decision_path, record)
        return {
            "ok": True,
            "idempotent": bool(queued.get("idempotent")),
            "job_id": job_id,
            "batch_id": batch_id,
            "decision": "rerecord",
            "new_job_id": queued["new_job_id"],
            "queue_ini": queued["queue_ini"],
            "attempt": queued.get("attempt"),
            "parent_job_id": job_id,
            "decision_json": str(decision_path.resolve()),
            **started,
        }

    with batch_lock(dirs, batch_id):
        state = load_state(dirs, batch_id)
        if state is None or job_id not in (state.get("jobs") or {}):
            raise BatchError("找不到 job：%s" % job_id)
        job = state["jobs"][job_id]
        status = job.get("status")
        if status in {None, "queued", "running"}:
            raise BatchError("job 尚未出結果，不能決策：%s" % job_id)
        existing = read_json_object(decision_path)

        if status == "failed" and not force:
            raise BatchError("失敗且沒有影片的 job 若要判過，請加 --force")

        if job.get("next_job_id") and not force:
            raise BatchError("此 job 已排重錄（%s），若要改判通過請加 --force" % job["next_job_id"])

        if job.get("next_job_id") and force:
            cancel_queued_child(dirs, job, state)

        if status == "passed" and existing and existing.get("decision") == "pass" and not force:
            return {
                "ok": True,
                "idempotent": True,
                "job_id": job_id,
                "batch_id": batch_id,
                "decision": "pass",
                "new_job_id": None,
                "decision_json": str(decision_path.resolve()),
            }

        record = _decision_payload(
            job_id=job_id,
            batch_id=batch_id,
            decision="pass",
            by=by,
            note=note,
            overrides=overrides,
            force=force,
            next_job_id=None,
        )
        atomic_write_json(decision_path, record)
        job["status"] = "passed"
        job["next_job_id"] = None
        job["updated_at"] = now_iso()
        label = job.get("label")
        if label:
            state.setdefault("latest_by_label", {})[label] = job_id
        save_state(dirs, state)
        return {
            "ok": True,
            "idempotent": False,
            "job_id": job_id,
            "batch_id": batch_id,
            "decision": "pass",
            "new_job_id": None,
            "decision_json": str(decision_path.resolve()),
        }


# --- the Viewer's alerts into the outbox -----------------------------------------------


def alert_dirs(dirs: dict) -> dict:
    root = dirs["root"] / "alerts"
    return {"alerts": root, "processed": root / "processed", "rejected": root / "rejected"}


def _safe_or_none(value, what: str, limit: int) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        text = assert_safe_id(value, what)
    except BatchError:
        return None
    return text if len(text) <= limit else None


def _alert_job_label(dirs: dict, batch_id: str | None, job_id: str) -> str | None:
    """The label of the job an alert is about, from its batch's state; None
    when unknown."""
    try:
        state = load_state(dirs, batch_id) if batch_id else None
        if state is None:
            state, _job = find_job_record(dirs, job_id)
    except (BatchError, OSError):
        return None
    job = ((state or {}).get("jobs") or {}).get(job_id) or {}
    label = _one_line(job.get("label") or "")
    return label[:ALERT_LABEL_MAX] if label else None


def alert_notification(dirs: dict, alert: dict) -> tuple[str, dict]:
    """(outbox file name, notification) for one alert; BatchError when the
    alert is not one this version takes."""
    if alert.get("schema") != 1:
        raise BatchError("alert schema 不是 1")
    alert_id = _safe_or_none(alert.get("alert_id"), "alert_id", ALERT_ID_MAX)
    if not alert_id:
        raise BatchError("alert_id 不合法")
    kind = str(alert.get("kind") or "").strip().lower()
    if not ALERT_KIND_RE.match(kind):
        raise BatchError("alert kind 不合法")
    stem = alert_id if alert_id.startswith("alert-") else "alert-%s" % alert_id
    batch_id = _safe_or_none(alert.get("batch_id"), "batch_id", BATCH_ID_MAX)
    job_id = _safe_or_none(alert.get("job_id"), "job_id", JOB_ID_MAX)
    failure_kind = normalize_failure_kind(alert.get("failure_kind"))
    message = _one_line(alert.get("message"))
    created = alert.get("created_at")
    created = created if isinstance(created, str) and 0 < len(created) <= 40 else now_iso()
    payload = {
        "schema": 1,
        "event": None,
        "notification_id": "notify-%s" % stem,
        "batch_id": batch_id or SYSTEM_ALERT_BATCH,
        "job_id": None,
        "label": None,
        "attempt": None,
        "verdict": None,
        "summary": None,
        "report_json": None,
        "report_md": None,
        "contact_jpg": None,
        "failed_json": None,
        "summary_md": None,
        "created_at": created,
        "notified": False,
        "notified_at": None,
        "channel_message_id": None,
        "source": ALERT_SOURCE,
        "alert_id": alert_id,
        "alert_kind": kind,
        "alert_job_id": job_id,
        "failure_kind": failure_kind,
    }
    prefix = ALERT_PREFIX.get(kind, "【Polaris Cam 告警：%s】" % kind)
    about = ""
    if job_id:
        label = _alert_job_label(dirs, batch_id, job_id)
        payload["alert_job_label"] = label
        about = "「%s」job %s：" % (label, job_id) if label else "job %s：" % job_id
    text = message or ALERT_DEFAULT_TEXT.get(kind) or failure_kind_label(failure_kind) or kind
    kind_word = failure_kind_label(failure_kind)
    if kind_word and kind_word not in text:
        text = "%s（%s）" % (text, kind_word)
    payload.update(
        {
            "event": "batch_complete",
            "verdict": ALERT_VERDICT.get(kind, "WARN"),
            "summary": prefix + about + text,
        }
    )
    return "%s.notify.json" % stem, payload


def _move_alert(path: Path, folder: Path) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / path.name
    os.replace(path, target)
    return target


def ingest_alerts(dirs: dict, *, log=print, now: float | None = None) -> dict:
    """batch\\alerts\\*.alert.json (by name: time order; .tmp ignored) into
    batch\\mirai\\outbox\\alert-<id>.notify.json, each written once
    (notified false until MIRAI sends it, so nothing is lost while MIRAI is
    away), then the alert moved to alerts\\processed\\. A file that is not
    an alert this version takes is left for now and moved to
    alerts\\rejected\\ once it is a minute old."""
    folders = alert_dirs(dirs)
    counts = {"notified": 0, "existing": 0, "rejected": 0, "skipped": 0, "busy": 0}
    if not folders["alerts"].is_dir():
        return counts
    names = sorted(p for p in folders["alerts"].glob("*" + ALERT_SUFFIX) if p.is_file())
    if not names:
        return counts
    now = time.time() if now is None else float(now)
    try:
        lock = ExclusiveLock(dirs["state"] / "_alerts.lock", timeout=ALERT_LOCK_TIMEOUT)
        lock.acquire()
    except LockError:
        counts["busy"] += 1
        return counts
    try:
        for path in names:
            if not path.is_file():
                continue
            data = read_json_lenient(path)
            try:
                if data is None:
                    raise BatchError("不是 JSON 物件")
                name, payload = alert_notification(dirs, data)
            except BatchError as exc:
                try:
                    age = now - path.stat().st_mtime
                except OSError:
                    continue
                if age >= ALERT_BAD_AFTER_SECONDS:
                    try:
                        _move_alert(path, folders["rejected"])
                        counts["rejected"] += 1
                        log("告警檔不合格，移到 rejected：%s（%s）" % (path.name, exc))
                    except OSError:
                        counts["skipped"] += 1
                else:
                    counts["skipped"] += 1
                continue
            target = _notify_path(dirs, name)
            existing = _existing_notify(target)
            if existing is not None and existing.get("alert_id") != payload["alert_id"]:
                counts["skipped"] += 1
                log("告警通知檔名已被占用，先留著：%s" % target.name)
                continue
            if existing is None:
                processed = folders["processed"] / path.name
                payload["alert_json"] = str(processed.resolve())
                atomic_write_json(target, payload)
                counts["notified"] += 1
                log("告警 %s（%s）→ %s" % (payload["alert_id"], payload["alert_kind"], target.name))
            else:
                counts["existing"] += 1
            try:
                _move_alert(path, folders["processed"])
            except OSError as exc:
                log("告警檔搬不動（下輪再試）：%s（%s）" % (path.name, exc))
    finally:
        lock.release()
    return counts
