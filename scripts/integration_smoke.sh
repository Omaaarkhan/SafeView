#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${1:-http://localhost:3000}"
WORKER_URL="${2:-http://localhost:8000}"
TMP_DIR="$(mktemp -d)"
VIDEO_PATH="${TMP_DIR}/sample.mp4"
COOKIE_JAR="${TMP_DIR}/cookies.txt"

echo "Generating sample video..."
python3 /Users/omar/Downloads/GIT/safeView/scripts/generate_sample_video.py --out "${VIDEO_PATH}" >/dev/null
FILE_SIZE=$(python3 -c 'import os,sys; print(os.path.getsize(sys.argv[1]))' "${VIDEO_PATH}")

echo "Init upload..."
INIT_JSON=$(curl -sS -X POST "${BASE_URL}/api/v1/uploads/init" \
  -c "${COOKIE_JAR}" -b "${COOKIE_JAR}" \
  -H "Content-Type: application/json" \
  -d "{\"filename\":\"sample.mp4\",\"mimeType\":\"video/mp4\",\"sizeBytes\":${FILE_SIZE}}")

UPLOAD_URL=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["uploadUrl"])' "${INIT_JSON}")
OBJECT_KEY=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["objectKey"])' "${INIT_JSON}")

echo "Upload to storage..."
curl -sS -X PUT "${UPLOAD_URL}" -H "Content-Type: video/mp4" --data-binary "@${VIDEO_PATH}" >/dev/null

echo "Create job..."
JOB_JSON=$(curl -sS -X POST "${BASE_URL}/api/v1/jobs" \
  -c "${COOKIE_JAR}" -b "${COOKIE_JAR}" \
  -H "Content-Type: application/json" \
  -d "{\"sourceObjectKey\":\"${OBJECT_KEY}\",\"sourceFilename\":\"sample.mp4\",\"sourceMimeType\":\"video/mp4\",\"sourceSizeBytes\":${FILE_SIZE},\"warningLeadSeconds\":3}")

JOB_ID=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["jobId"])' "${JOB_JSON}")
echo "Job ID: ${JOB_ID}"

echo "Kick worker..."
curl -sS -X POST "${WORKER_URL}/worker/kick" >/dev/null || true

echo "Polling job status..."
for _ in $(seq 1 120); do
  STATUS_JSON=$(curl -sS -c "${COOKIE_JAR}" -b "${COOKIE_JAR}" "${BASE_URL}/api/v1/jobs/${JOB_ID}")
  STATUS=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["status"])' "${STATUS_JSON}")
  echo "status=${STATUS}"
  if [[ "${STATUS}" == "completed" ]]; then
    break
  fi
  if [[ "${STATUS}" == "failed" || "${STATUS}" == "dead_letter" ]]; then
    echo "Job failed: ${STATUS_JSON}" >&2
    exit 1
  fi
  sleep 2

done

echo "Fetch results..."
RESULTS_JSON=$(curl -sS -c "${COOKIE_JAR}" -b "${COOKIE_JAR}" "${BASE_URL}/api/v1/jobs/${JOB_ID}/results")
echo "${RESULTS_JSON}" | python3 -m json.tool >/dev/null

echo "Smoke test passed"
