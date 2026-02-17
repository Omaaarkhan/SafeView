#!/usr/bin/env python3
"""SafeView worker service: drains queued jobs and processes videos."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, Optional
from uuid import uuid4

import boto3
import redis
from fastapi import FastAPI, Header, HTTPException

APP = FastAPI(title="safeview-worker", version="0.2.0")

_DRAIN_LOCK = threading.Lock()
_IS_DRAINING = False

DEFAULT_DETECTOR_CONFIG = {
    "luminanceDeltaThreshold": 0.11,
    "redDeltaThreshold": 0.18,
    "minCoverageThreshold": 0.01,
    "eventMergeGapSeconds": 1,
    "confidenceThreshold": 0.55,
}

VALID_STAGE_TRANSITIONS = {
    "uploaded": {"queued", "failed", "dead_letter"},
    "queued": {"detecting", "failed", "dead_letter"},
    "detecting": {"rendering", "failed", "dead_letter"},
    "rendering": {"reporting", "failed", "dead_letter"},
    "reporting": {"done", "failed", "dead_letter"},
    "failed": {"queued", "dead_letter"},
    "done": set(),
    "dead_letter": set(),
}


def is_valid_stage_transition(current_stage: str, next_stage: str) -> bool:
    if current_stage == next_stage:
        return True
    return next_stage in VALID_STAGE_TRANSITIONS.get(current_stage, set())


def log_event(level: str, message: str, **context: Any) -> None:
    payload = {
        "level": level,
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "message": message,
        **context,
    }
    print(json.dumps(payload), flush=True)


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def parse_iso(value: str) -> Optional[datetime]:
    if not value:
        return None
    try:
        cleaned = value.replace("Z", "+00:00")
        return datetime.fromisoformat(cleaned)
    except ValueError:
        return None


def env(name: str, default: Optional[str] = None) -> str:
    value = os.getenv(name, default)
    if value is None:
        raise RuntimeError(f"Missing required env var: {name}")
    return value


def int_env(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = os.getenv(name)
    if raw is None:
        return default
    try:
        parsed = int(raw)
    except ValueError:
        return default
    return max(minimum, min(maximum, parsed))


def get_redis() -> redis.Redis:
    return redis.Redis.from_url(env("REDIS_URL"), decode_responses=True)


def get_s3_client():
    return boto3.client(
        "s3",
        endpoint_url=env("R2_ENDPOINT"),
        aws_access_key_id=env("R2_ACCESS_KEY_ID"),
        aws_secret_access_key=env("R2_SECRET_ACCESS_KEY"),
        region_name="auto",
    )


def queue_key() -> str:
    return os.getenv("JOB_QUEUE_KEY", "safeview:queue:jobs")


def delayed_queue_key() -> str:
    return os.getenv("JOB_DELAYED_QUEUE_KEY", "safeview:queue:delayed")


def dead_queue_key() -> str:
    return os.getenv("JOB_DEAD_QUEUE_KEY", "safeview:queue:dead")


def job_prefix() -> str:
    return os.getenv("JOB_KEY_PREFIX", "safeview:job:")


def job_ttl_seconds() -> int:
    return int_env("JOB_TTL_SECONDS", 86400, 3600, 2592000)


def worker_kick_token() -> str:
    return os.getenv("WORKER_KICK_TOKEN", "")


def job_key(job_id: str) -> str:
    return f"{job_prefix()}{job_id}"


def job_index_key() -> str:
    return os.getenv("JOB_INDEX_KEY", "safeview:jobs:all")


def processing_index_key() -> str:
    return os.getenv("JOB_PROCESSING_INDEX_KEY", "safeview:jobs:processing")


def metrics_hash_key() -> str:
    return os.getenv("METRICS_HASH_KEY", "safeview:metrics:counters")


def idempotency_prefix() -> str:
    return os.getenv("JOB_IDEMPOTENCY_KEY_PREFIX", "safeview:idem:")


def job_lock_prefix() -> str:
    return os.getenv("JOB_LOCK_PREFIX", "safeview:lock:job:")


def detector_config_key() -> str:
    return os.getenv("DETECTOR_CONFIG_KEY", "safeview:config:detector:v1")


def storage_cleanup_queue_key() -> str:
    return os.getenv("STORAGE_CLEANUP_QUEUE_KEY", "safeview:cleanup:storage")


def max_job_retries() -> int:
    return int_env("MAX_JOB_RETRIES", 2, 0, 10)


def retry_delay_base_seconds() -> int:
    return int_env("RETRY_DELAY_SECONDS_BASE", 30, 5, 3600)


def compute_retry_delay_seconds(retry_count: int) -> int:
    normalized_retry = max(1, retry_count)
    return retry_delay_base_seconds() * (2 ** (normalized_retry - 1))


def stuck_job_minutes() -> int:
    return int_env("STUCK_JOB_MINUTES", 45, 5, 1440)


def job_lock_ttl_seconds() -> int:
    return int_env("JOB_LOCK_TTL_SECONDS", 1800, 60, 10800)


def get_detector_config() -> Dict[str, float]:
    redis_client = get_redis()
    raw = redis_client.get(detector_config_key())
    if not raw:
        return dict(DEFAULT_DETECTOR_CONFIG)

    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return dict(DEFAULT_DETECTOR_CONFIG)

    if not isinstance(parsed, dict):
        return dict(DEFAULT_DETECTOR_CONFIG)

    merged = dict(DEFAULT_DETECTOR_CONFIG)
    for key in merged:
        value = parsed.get(key)
        if isinstance(value, (int, float)):
            merged[key] = float(value)

    merged["luminanceDeltaThreshold"] = min(max(merged["luminanceDeltaThreshold"], 0.01), 1.0)
    merged["redDeltaThreshold"] = min(max(merged["redDeltaThreshold"], 0.01), 2.0)
    merged["minCoverageThreshold"] = min(max(merged["minCoverageThreshold"], 0.0001), 1.0)
    merged["eventMergeGapSeconds"] = min(max(merged["eventMergeGapSeconds"], 0.0), 10.0)
    merged["confidenceThreshold"] = min(max(merged["confidenceThreshold"], 0.0), 1.0)

    return merged


def incr_metric(field: str, amount: int = 1) -> None:
    redis_client = get_redis()
    redis_client.hincrby(metrics_hash_key(), field, amount)


def observe_queue_depth() -> None:
    redis_client = get_redis()
    redis_client.hset(
        metrics_hash_key(),
        mapping={
            "queueDepthMain": redis_client.llen(queue_key()),
            "queueDepthDelayed": redis_client.zcard(delayed_queue_key()),
            "queueDepthDead": redis_client.llen(dead_queue_key()),
            "queueDepthObservedAt": utc_now_iso(),
        },
    )


def set_job_fields(
    job_id: str,
    mapping: Dict[str, str],
    *,
    enforce_stage_transition: bool = True,
) -> None:
    redis_client = get_redis()
    key = job_key(job_id)
    current = redis_client.hgetall(key)

    if not current:
        raise RuntimeError(f"Job not found: {job_id}")

    next_stage = mapping.get("stage")
    current_stage = current.get("stage", "uploaded")

    if (
        enforce_stage_transition
        and next_stage
        and not is_valid_stage_transition(current_stage, next_stage)
    ):
        raise RuntimeError(
            f"Invalid stage transition for job {job_id}: {current_stage} -> {next_stage}"
        )

    status = mapping.get("status")

    mapping["updatedAt"] = utc_now_iso()
    redis_client.hset(key, mapping=mapping)
    redis_client.expire(key, job_ttl_seconds())

    if status == "processing":
        redis_client.sadd(processing_index_key(), job_id)
    elif status in {"completed", "failed", "dead_letter", "queued", "uploaded"}:
        redis_client.srem(processing_index_key(), job_id)


def get_job(job_id: str) -> Dict[str, str]:
    return get_redis().hgetall(job_key(job_id))


def write_processing_manifest(
    manifest_path: Path,
    *,
    job_id: str,
    source_filename: str,
    source_mime_type: str,
    source_size_bytes: int,
    source_path: Path,
    warning_lead_seconds: int,
    detector_config: Dict[str, float],
) -> None:
    manifest = {
        "id": job_id,
        "sourceFilename": source_filename,
        "sourceMimeType": source_mime_type,
        "sourceSizeBytes": source_size_bytes,
        "sourcePath": str(source_path),
        "status": "queued",
        "stage": "queued",
        "progressPct": 5,
        "createdAt": utc_now_iso(),
        "updatedAt": utc_now_iso(),
        "config": {
            "warningLeadSeconds": warning_lead_seconds,
            "maskMode": "dynamic_blackout",
            "detector": detector_config,
        },
        "events": [],
        "summary": None,
        "graph": [],
        "artifacts": {
            "safeVideoPath": None,
            "reportPdfPath": None,
            "graphJsonPath": None,
        },
        "error": None,
    }
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")


def run_processing_script(manifest_path: Path) -> Dict:
    script = Path(__file__).with_name("process_video.py")
    command = [sys.executable, str(script), "--manifest", str(manifest_path)]

    result = subprocess.run(command, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        stderr = result.stderr.strip()
        raise RuntimeError(stderr or "process_video.py returned non-zero exit code")

    return json.loads(manifest_path.read_text(encoding="utf-8"))


def lock_key(job_id: str) -> str:
    return f"{job_lock_prefix()}{job_id}"


def acquire_job_lock(job_id: str) -> Optional[str]:
    redis_client = get_redis()
    token = str(uuid4())
    acquired = redis_client.set(lock_key(job_id), token, nx=True, ex=job_lock_ttl_seconds())
    if not acquired:
        return None
    return token


def release_job_lock(job_id: str, token: str) -> None:
    redis_client = get_redis()
    key = lock_key(job_id)
    current = redis_client.get(key)
    if current == token:
        redis_client.delete(key)


def enqueue_delayed_retry(job_id: str, delay_seconds: int) -> int:
    ready_at = int(time.time()) + max(1, delay_seconds)
    redis_client = get_redis()
    redis_client.zadd(delayed_queue_key(), {job_id: ready_at})
    return ready_at


def promote_due_delayed_jobs(limit: int = 100) -> int:
    redis_client = get_redis()
    now = int(time.time())
    due_jobs = redis_client.zrangebyscore(delayed_queue_key(), 0, now, start=0, num=limit)

    promoted = 0
    for job_id in due_jobs:
        removed = redis_client.zrem(delayed_queue_key(), job_id)
        if removed:
            redis_client.rpush(queue_key(), job_id)
            promoted += 1

    if promoted:
        incr_metric("jobsPromotedFromDelayed", promoted)
        observe_queue_depth()

    return promoted


def schedule_retry_or_dead_letter(job_id: str, error_code: str, message: str) -> None:
    job = get_job(job_id)
    if not job:
        return

    retry_count = int(job.get("retryCount", "0")) + 1
    attempt_time = utc_now_iso()

    set_job_fields(
        job_id,
        {
            "status": "failed",
            "stage": "failed",
            "progressPct": "100",
            "retryCount": str(retry_count),
            "lastErrorCode": error_code,
            "lastAttemptAt": attempt_time,
            "error": message,
        },
    )

    if retry_count <= max_job_retries():
        delay_seconds = compute_retry_delay_seconds(retry_count)
        ready_at = enqueue_delayed_retry(job_id, delay_seconds)

        set_job_fields(
            job_id,
            {
                "status": "queued",
                "stage": "queued",
                "progressPct": "5",
                "lastAttemptAt": attempt_time,
                "error": message,
            },
        )

        incr_metric("jobsRetried", 1)
        log_event(
            "warn",
            "Job scheduled for retry",
            jobId=job_id,
            retryCount=retry_count,
            readyAt=ready_at,
            errorCode=error_code,
        )
        observe_queue_depth()
        return

    set_job_fields(
        job_id,
        {
            "status": "dead_letter",
            "stage": "dead_letter",
            "progressPct": "100",
            "lastErrorCode": error_code,
            "lastAttemptAt": attempt_time,
            "error": message,
        },
    )
    get_redis().rpush(dead_queue_key(), job_id)
    incr_metric("jobsDeadLetter", 1)
    observe_queue_depth()

    log_event(
        "error",
        "Job moved to dead letter queue",
        jobId=job_id,
        retryCount=retry_count,
        errorCode=error_code,
    )


def process_job(job_id: str) -> None:
    job = get_job(job_id)
    if not job:
        log_event("warn", "Skipping missing job", jobId=job_id)
        return

    lock_token = acquire_job_lock(job_id)
    if not lock_token:
        incr_metric("jobsLockContended", 1)
        log_event("warn", "Skipping locked job", jobId=job_id)
        return

    temp_root: Optional[Path] = None

    try:
        source_key = job.get("sourceObjectKey", "")
        if not source_key:
            schedule_retry_or_dead_letter(job_id, "SOURCE_KEY_MISSING", "Missing sourceObjectKey")
            return

        set_job_fields(
            job_id,
            {
                "status": "processing",
                "stage": "detecting",
                "progressPct": "20",
                "lastAttemptAt": utc_now_iso(),
                "error": "",
            },
        )

        temp_root = Path(tempfile.mkdtemp(prefix=f"safeview-{job_id}-"))
        input_dir = temp_root / "input"
        jobs_dir = temp_root / "jobs"
        input_dir.mkdir(parents=True, exist_ok=True)
        jobs_dir.mkdir(parents=True, exist_ok=True)

        source_name = job.get("sourceFilename", "upload.mp4")
        ext = Path(source_name).suffix or ".mp4"
        local_source = input_dir / f"{job_id}{ext}"

        s3 = get_s3_client()
        bucket = env("R2_BUCKET")
        s3.download_file(bucket, source_key, str(local_source))

        detector_config = get_detector_config()

        manifest_path = jobs_dir / f"{job_id}.json"
        warning_lead_seconds = int(job.get("warningLeadSeconds", "3"))

        write_processing_manifest(
            manifest_path,
            job_id=job_id,
            source_filename=source_name,
            source_mime_type=job.get("sourceMimeType", "video/mp4"),
            source_size_bytes=int(job.get("sourceSizeBytes", "0")),
            source_path=local_source,
            warning_lead_seconds=warning_lead_seconds,
            detector_config=detector_config,
        )

        set_job_fields(
            job_id,
            {
                "status": "processing",
                "stage": "rendering",
                "progressPct": "70",
            },
        )

        processed = run_processing_script(manifest_path)

        if processed.get("status") == "failed":
            raise RuntimeError(processed.get("error") or "Processing failed")

        artifacts = processed.get("artifacts", {})
        output_video_path = Path(artifacts.get("safeVideoPath", ""))
        report_pdf_path = Path(artifacts.get("reportPdfPath", ""))
        graph_json_path = Path(artifacts.get("graphJsonPath", ""))

        if not output_video_path.exists() or not report_pdf_path.exists() or not graph_json_path.exists():
            raise RuntimeError("Processing did not produce expected artifacts")

        set_job_fields(
            job_id,
            {
                "status": "processing",
                "stage": "reporting",
                "progressPct": "85",
            },
        )

        safe_video_key = f"outputs/{job_id}.mp4"
        report_pdf_key = f"reports/{job_id}.pdf"
        graph_json_key = f"graphs/{job_id}.json"

        s3.upload_file(str(output_video_path), bucket, safe_video_key)
        s3.upload_file(str(report_pdf_path), bucket, report_pdf_key)
        s3.upload_file(str(graph_json_path), bucket, graph_json_key)

        set_job_fields(
            job_id,
            {
                "status": "completed",
                "stage": "done",
                "progressPct": "100",
                "summary": json.dumps(processed.get("summary", {})),
                "events": json.dumps(processed.get("events", [])),
                "graph": json.dumps(processed.get("graph", [])),
                "safeVideoObjectKey": safe_video_key,
                "reportPdfObjectKey": report_pdf_key,
                "graphJsonObjectKey": graph_json_key,
                "lastErrorCode": "",
                "error": "",
            },
        )

        incr_metric("jobsCompleted", 1)
        observe_queue_depth()

        log_event("info", "Job completed", jobId=job_id)
    except Exception as exc:  # pylint: disable=broad-except
        incr_metric("jobsFailed", 1)
        schedule_retry_or_dead_letter(job_id, "PROCESSING_FAILED", str(exc))
        log_event("error", "Job processing failed", jobId=job_id, error=str(exc))
    finally:
        if temp_root is not None:
            shutil.rmtree(temp_root, ignore_errors=True)
        release_job_lock(job_id, lock_token)


def drain_queue() -> None:
    global _IS_DRAINING
    try:
        redis_client = get_redis()
        while True:
            job_id = redis_client.lpop(queue_key())
            if not job_id:
                break
            process_job(str(job_id))
    finally:
        with _DRAIN_LOCK:
            _IS_DRAINING = False


def start_drain_if_needed() -> bool:
    global _IS_DRAINING
    with _DRAIN_LOCK:
        if _IS_DRAINING:
            return False
        _IS_DRAINING = True

    thread = threading.Thread(target=drain_queue, daemon=True)
    thread.start()
    return True


def recover_stuck_jobs(limit: int = 300) -> Dict[str, int]:
    redis_client = get_redis()
    cutoff = datetime.now(timezone.utc) - timedelta(minutes=stuck_job_minutes())
    recovered = 0
    skipped = 0

    cursor = 0
    checked = 0

    while True:
        cursor, job_ids = redis_client.sscan(processing_index_key(), cursor=cursor, count=100)
        for job_id in job_ids:
            if checked >= limit:
                break
            checked += 1

            job = get_job(job_id)
            if not job:
                redis_client.srem(processing_index_key(), job_id)
                continue

            if job.get("status") != "processing":
                redis_client.srem(processing_index_key(), job_id)
                skipped += 1
                continue

            updated_at = parse_iso(job.get("updatedAt", ""))
            if updated_at is None or updated_at.replace(tzinfo=timezone.utc) > cutoff:
                skipped += 1
                continue

            schedule_retry_or_dead_letter(job_id, "STUCK_TIMEOUT", "Processing exceeded stuck-job threshold")
            recovered += 1

        if checked >= limit or cursor == 0:
            break

    if recovered:
        incr_metric("jobsRecoveredFromStuck", recovered)

    return {"checked": checked, "recovered": recovered, "skipped": skipped}


def cleanup_expired_jobs(limit: int = 500) -> Dict[str, int]:
    redis_client = get_redis()
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=job_ttl_seconds())

    cursor = 0
    checked = 0
    deleted = 0

    while True:
        cursor, job_ids = redis_client.sscan(job_index_key(), cursor=cursor, count=100)

        for job_id in job_ids:
            if checked >= limit:
                break
            checked += 1

            job = get_job(job_id)
            if not job:
                redis_client.srem(job_index_key(), job_id)
                redis_client.srem(processing_index_key(), job_id)
                continue

            updated_at = parse_iso(job.get("updatedAt", ""))
            if updated_at is None:
                updated_at = parse_iso(job.get("createdAt", ""))
            if updated_at is None:
                continue

            normalized = updated_at
            if normalized.tzinfo is None:
                normalized = normalized.replace(tzinfo=timezone.utc)

            if normalized > cutoff:
                continue

            safe_key = job.get("safeVideoObjectKey")
            report_key = job.get("reportPdfObjectKey")
            graph_key = job.get("graphJsonObjectKey")

            for key_value in [safe_key, report_key, graph_key]:
                if key_value:
                    redis_client.rpush(
                        storage_cleanup_queue_key(),
                        json.dumps({"jobId": job_id, "objectKey": key_value, "queuedAt": utc_now_iso()}),
                    )

            idem_key = job.get("idempotencyKey")
            if idem_key:
                redis_client.delete(f"{idempotency_prefix()}{idem_key}")

            redis_client.delete(job_key(job_id))
            redis_client.srem(job_index_key(), job_id)
            redis_client.srem(processing_index_key(), job_id)
            deleted += 1

        if checked >= limit or cursor == 0:
            break

    if deleted:
        incr_metric("jobsCleanedUp", deleted)

    return {"checked": checked, "deleted": deleted}


def verify_kick_auth(authorization: Optional[str]) -> None:
    token = worker_kick_token()
    if not token:
        return

    expected = f"Bearer {token}"
    if authorization != expected:
        raise HTTPException(status_code=401, detail="Unauthorized")


@APP.get("/worker/health")
def health() -> Dict[str, object]:
    redis_client = get_redis()
    return {
        "ok": True,
        "queueDepth": redis_client.llen(queue_key()),
        "delayedDepth": redis_client.zcard(delayed_queue_key()),
        "deadDepth": redis_client.llen(dead_queue_key()),
        "isDraining": _IS_DRAINING,
    }


@APP.get("/worker/metrics")
def metrics(authorization: Optional[str] = Header(default=None)) -> Dict[str, object]:
    verify_kick_auth(authorization)
    redis_client = get_redis()
    hash_values = redis_client.hgetall(metrics_hash_key())

    return {
        "metrics": hash_values,
        "queues": {
            "main": redis_client.llen(queue_key()),
            "delayed": redis_client.zcard(delayed_queue_key()),
            "dead": redis_client.llen(dead_queue_key()),
        },
        "isDraining": _IS_DRAINING,
    }


@APP.post("/worker/tick")
def tick(authorization: Optional[str] = Header(default=None)) -> Dict[str, object]:
    verify_kick_auth(authorization)
    promoted = promote_due_delayed_jobs()
    recovered = recover_stuck_jobs(limit=200)

    return {
        "ok": True,
        "promoted": promoted,
        "recovered": recovered,
    }


@APP.post("/worker/kick")
def kick(authorization: Optional[str] = Header(default=None)) -> Dict[str, object]:
    verify_kick_auth(authorization)
    promoted = promote_due_delayed_jobs()
    recovered = recover_stuck_jobs(limit=200)
    started = start_drain_if_needed()
    observe_queue_depth()

    return {
        "accepted": True,
        "started": started,
        "isDraining": _IS_DRAINING,
        "promoted": promoted,
        "recovered": recovered,
        "queueDepth": get_redis().llen(queue_key()),
    }


@APP.post("/worker/cleanup")
def cleanup(authorization: Optional[str] = Header(default=None)) -> Dict[str, object]:
    verify_kick_auth(authorization)
    summary = cleanup_expired_jobs(limit=500)
    observe_queue_depth()
    return {
        "ok": True,
        **summary,
    }
