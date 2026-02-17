# Credential Handoff Checklist

## Web (Vercel)

Set these environment variables in Vercel project settings:

- `R2_ENDPOINT`
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `R2_BUCKET`
- `UPSTASH_REDIS_REST_URL` (or `REDIS_URL` for self-hosted Redis)
- `UPSTASH_REDIS_REST_TOKEN` (if using Upstash REST)
- `WORKER_KICK_URL`
- `WORKER_CLEANUP_URL` (optional, otherwise derived from kick URL)
- `WORKER_KICK_TOKEN`
- `SESSION_SIGNING_SECRET`
- `METRICS_ADMIN_TOKEN`
- Queue keys and limits from `.env.example` defaults

## Worker (Render/Railway)

Set these environment variables in worker service:

- `REDIS_URL`
- `R2_ENDPOINT`
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `R2_BUCKET`
- `WORKER_KICK_TOKEN`
- Queue keys and retry limits from `.env.example` defaults

## R2 Bucket CORS

Allow origin(s):

- local: `http://localhost:3000`
- deployed web URL

Allow methods:

- `PUT`, `GET`, `HEAD`

Allow headers:

- `Content-Type`

## Final Validation Steps

1. Run preflight scripts:
- `scripts/preflight_web_env.sh`
- `scripts/preflight_worker_env.sh`
2. Upload sample video in UI and ensure enqueue returns `isDuplicate` false first run.
3. Re-submit same object key and confirm `isDuplicate` true.
4. Confirm `/worker/metrics` and `/api/v1/admin/metrics` report queue counters.
5. Trigger cleanup endpoint and verify summary response.
