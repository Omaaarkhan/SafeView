#!/usr/bin/env python3
"""Run offline detector evaluation against a fixture manifest."""

from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List

from process_video import DEFAULT_DETECTOR_CONFIG, consolidate_events, detect_flashes


def overlap_ratio(a_start: int, a_end: int, b_start: int, b_end: int) -> float:
    overlap_start = max(a_start, b_start)
    overlap_end = min(a_end, b_end)
    overlap = max(0, overlap_end - overlap_start)
    base = max(1, b_end - b_start)
    return overlap / base


def load_fixture(path: Path) -> Dict:
    with path.open("r", encoding="utf-8") as handle:
        payload = json.load(handle)

    if not isinstance(payload, dict):
        raise ValueError("Fixture manifest must be a JSON object")

    videos = payload.get("videos")
    if not isinstance(videos, list):
        raise ValueError("Fixture manifest must contain a 'videos' array")

    return payload


def evaluate_video(video_entry: Dict, detector_config: Dict[str, float]) -> Dict:
    video_path = Path(video_entry["path"]).resolve()
    expected_events = video_entry.get("expectedEvents", [])

    metadata, hits, _graph = detect_flashes(video_path, detector_config)
    detected = consolidate_events(
        hits,
        metadata["fps"],
        metadata["durationMs"],
        detector_config["eventMergeGapSeconds"],
    )

    matched_expected = 0
    for expected in expected_events:
        start_ms = int(expected["startMs"])
        end_ms = int(expected["endMs"])
        for event in detected:
            if overlap_ratio(event.start_ms, event.end_ms, start_ms, end_ms) >= 0.5:
                matched_expected += 1
                break

    precision = 1.0 if not detected else matched_expected / len(detected)
    recall = 1.0 if not expected_events else matched_expected / len(expected_events)

    return {
        "path": str(video_path),
        "expectedCount": len(expected_events),
        "detectedCount": len(detected),
        "matchedExpected": matched_expected,
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "metadata": metadata,
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Evaluate SafeView detector")
    parser.add_argument("--fixture", required=True, help="Path to fixture manifest JSON")
    parser.add_argument("--config", required=False, help="Optional detector config JSON")
    parser.add_argument("--out", required=False, help="Optional explicit output path")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    fixture_path = Path(args.fixture).resolve()
    fixture = load_fixture(fixture_path)

    detector_config = dict(DEFAULT_DETECTOR_CONFIG)
    if args.config:
        with Path(args.config).resolve().open("r", encoding="utf-8") as handle:
            detector_config.update(json.load(handle))

    results: List[Dict] = []
    for entry in fixture["videos"]:
        results.append(evaluate_video(entry, detector_config))

    avg_precision = sum(item["precision"] for item in results) / max(1, len(results))
    avg_recall = sum(item["recall"] for item in results) / max(1, len(results))

    report = {
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "detectorConfig": detector_config,
        "videoCount": len(results),
        "averagePrecision": round(avg_precision, 4),
        "averageRecall": round(avg_recall, 4),
        "videos": results,
    }

    if args.out:
        out_path = Path(args.out).resolve()
    else:
        out_dir = Path(__file__).resolve().parents[2] / "artifacts" / "eval"
        out_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
        out_path = out_dir / f"baseline-{stamp}.json"

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(out_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
