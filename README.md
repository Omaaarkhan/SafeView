# SafeView

SafeView detects hazardous flashing in uploaded videos and outputs:

- remediated MP4 with blackout masking + countdown warning
- PDF event report
- timeline graph data

## Current architecture

- `/web`: Next.js UI + API orchestration
- `/worker`: FastAPI queue worker + processing pipeline
- Redis: queue/state/metrics/rate-limit/idempotency
- S3-compatible storage: source/output artifacts (R2 or MinIO)

## Implemented pre-credentials hardening

- direct-to-storage upload flow (no large body through app API)
- idempotent enqueue with duplicate detection
- session-bound job ownership controls
- per-scope token-bucket rate limits
- retry + delayed queue + dead-letter queue
- worker per-job lock + stuck-job recovery + cleanup endpoint
- detector threshold config from Redis with defaults
- feedback API for event review labels
- structured logs and Redis metrics endpoints

## Local emulation

```bash
docker compose up --build
```

Services:

- web: `http://localhost:3000`
- worker: `http://localhost:8000`
- redis: `localhost:6379`
- minio: `http://localhost:9000` (console `:9001`)

## Validation commands

```bash
cd /Users/omar/Downloads/GIT/safeView/web && npm run lint && npm run test && npm run build
cd /Users/omar/Downloads/GIT/safeView && python3 -m py_compile worker/app/*.py
python3 -m unittest discover worker/tests
```

## Deployment templates and preflight

- `web/vercel.json`
- `worker/render.yaml`
- `worker/railway.json`
- `scripts/preflight_web_env.sh`
- `scripts/preflight_worker_env.sh`
- `docs/CREDENTIAL_HANDOFF.md`

## Credentials blocked items

Live cloud wiring remains pending until credentials are provided:

- R2 live CORS + upload verification
- Upstash/Redis + worker production env injection
- Vercel to worker callback verification
- live quota observation
