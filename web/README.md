# SafeView Web

Next.js frontend and orchestration API.

## Run

```bash
cd /Users/omar/Downloads/GIT/safeView/web
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## API routes

- `GET /api/v1/session`
- `POST /api/v1/uploads/init`
- `POST /api/v1/jobs`
- `GET /api/v1/jobs/:jobId`
- `GET /api/v1/jobs/:jobId/results`
- `GET /api/v1/jobs/:jobId/events`
- `GET /api/v1/jobs/:jobId/artifact?kind=safe_video|pdf`
- `POST /api/v1/jobs/:jobId/feedback`
- `GET /api/v1/admin/metrics` (admin token)
- `POST /api/v1/admin/cleanup` (admin token)

## Quality checks

```bash
npm run lint
npm run test
npm run build
```

## Environment

See `/Users/omar/Downloads/GIT/safeView/web/.env.example`.
