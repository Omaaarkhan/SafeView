#!/usr/bin/env python3
"""Recover stuck processing jobs by moving them into retry/dead-letter flow."""

from __future__ import annotations

import json

from service import recover_stuck_jobs


def main() -> int:
    summary = recover_stuck_jobs(limit=1000)
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
