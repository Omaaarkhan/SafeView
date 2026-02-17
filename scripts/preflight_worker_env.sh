#!/usr/bin/env bash
set -euo pipefail

require_non_empty() {
  local key="$1"
  if [[ -z "${!key:-}" ]]; then
    echo "Missing required env: $key" >&2
    exit 1
  fi
}

require_non_empty "REDIS_URL"
require_non_empty "R2_ENDPOINT"
require_non_empty "R2_ACCESS_KEY_ID"
require_non_empty "R2_SECRET_ACCESS_KEY"
require_non_empty "R2_BUCKET"

if [[ ! "${R2_ENDPOINT}" =~ ^https?:// ]]; then
  echo "R2_ENDPOINT must start with http:// or https://" >&2
  exit 1
fi

echo "Worker env preflight passed"
