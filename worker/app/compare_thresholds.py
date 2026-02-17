#!/usr/bin/env python3
"""Compare baseline detector metrics against an alternate threshold config."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Compare detector threshold configs")
    parser.add_argument("--fixture", required=True, help="Fixture manifest path")
    parser.add_argument("--candidate-config", required=True, help="Candidate config JSON")
    parser.add_argument("--out", required=False, help="Output comparison path")
    return parser.parse_args()


def run_eval(script: Path, fixture: Path, config: Path, out_path: Path) -> dict:
    command = [
        sys.executable,
        str(script),
        "--fixture",
        str(fixture),
        "--config",
        str(config),
        "--out",
        str(out_path),
    ]
    result = subprocess.run(command, check=False, capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or "evaluate_detector failed")

    return json.loads(out_path.read_text(encoding="utf-8"))


def main() -> int:
    args = parse_args()
    root = Path(__file__).resolve().parents[2]
    eval_script = Path(__file__).with_name("evaluate_detector.py")
    fixture = Path(args.fixture).resolve()
    candidate_config = Path(args.candidate_config).resolve()

    eval_dir = root / "artifacts" / "eval"
    eval_dir.mkdir(parents=True, exist_ok=True)

    baseline_config = eval_dir / "baseline-default-config.json"
    baseline_config.write_text(
        json.dumps(
            {
                "luminanceDeltaThreshold": 0.11,
                "redDeltaThreshold": 0.18,
                "minCoverageThreshold": 0.01,
                "eventMergeGapSeconds": 1,
                "confidenceThreshold": 0.55,
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    baseline_report_path = eval_dir / "baseline-report.json"
    candidate_report_path = eval_dir / "candidate-report.json"

    baseline = run_eval(eval_script, fixture, baseline_config, baseline_report_path)
    candidate = run_eval(eval_script, fixture, candidate_config, candidate_report_path)

    comparison = {
        "baseline": {
            "averagePrecision": baseline["averagePrecision"],
            "averageRecall": baseline["averageRecall"],
        },
        "candidate": {
            "averagePrecision": candidate["averagePrecision"],
            "averageRecall": candidate["averageRecall"],
        },
        "delta": {
            "precision": round(candidate["averagePrecision"] - baseline["averagePrecision"], 4),
            "recall": round(candidate["averageRecall"] - baseline["averageRecall"], 4),
        },
    }

    if args.out:
        out_path = Path(args.out).resolve()
    else:
        out_path = eval_dir / "comparison.json"

    out_path.write_text(json.dumps(comparison, indent=2), encoding="utf-8")
    print(out_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
