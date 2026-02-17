# Worker Service

`worker/app/service.py` exposes queue-driven processing APIs for Render/Railway.

## Endpoints

- `GET /worker/health`
- `GET /worker/metrics` (auth token)
- `POST /worker/tick` (auth token)
- `POST /worker/kick` (auth token)
- `POST /worker/cleanup` (auth token)

## Local run

```bash
cd /Users/omar/Downloads/GIT/safeView
python3 -m pip install -r worker/requirements.txt
cd /Users/omar/Downloads/GIT/safeView/worker
uvicorn app.service:APP --host 0.0.0.0 --port 8000
```

## Recovery and maintenance scripts

- `worker/app/recover_stuck_jobs.py`
- `worker/app/cleanup_jobs.py`

## Detector evaluation scripts

- `worker/app/evaluate_detector.py`
- `worker/app/compare_thresholds.py`
- fixture template: `worker/fixtures/eval-fixture.example.json`

## Processing behavior

- Pops job IDs from main queue.
- Promotes due delayed retries.
- Applies per-job lock before processing.
- Retries failed jobs with exponential backoff.
- Moves exhausted jobs to dead-letter queue.
- Uploads MP4/PDF/graph artifacts to storage.
- Updates job state + metrics in Redis.
