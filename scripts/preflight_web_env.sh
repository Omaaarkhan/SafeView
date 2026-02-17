#!/usr/bin/env bash
set -euo pipefail

require_non_empty() {
  local key="$1"
  if [[ -z "${!key:-}" ]]; then
    echo "Missing required env: $key" >&2
    exit 1
  fi
}

require_non_empty "R2_ENDPOINT"
require_non_empty "R2_ACCESS_KEY_ID"
require_non_empty "R2_SECRET_ACCESS_KEY"
require_non_empty "R2_BUCKET"
require_non_empty "SESSION_SIGNING_SECRET"

if [[ -z "${REDIS_URL:-}" ]]; then
  require_non_empty "UPSTASH_REDIS_REST_URL"
  require_non_empty "UPSTASH_REDIS_REST_TOKEN"
fi

require_non_empty "WORKER_KICK_URL"

if [[ ! "${R2_ENDPOINT}" =~ ^https?:// ]]; then
  echo "R2_ENDPOINT must start with http:// or https://" >&2
  exit 1
fi

if [[ ! "${WORKER_KICK_URL}" =~ ^https?:// ]]; then
  echo "WORKER_KICK_URL must start with http:// or https://" >&2
  exit 1
fi

echo "Web env preflight passed"
