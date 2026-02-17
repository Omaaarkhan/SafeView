#!/usr/bin/env python3
"""Cleanup expired jobs and queue storage keys for deletion."""

from __future__ import annotations

import json

from service import cleanup_expired_jobs


def main() -> int:
    summary = cleanup_expired_jobs(limit=2000)
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
