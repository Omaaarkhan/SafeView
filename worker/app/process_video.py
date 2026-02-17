#!/usr/bin/env python3
"""SafeView worker: detect flashing hazards, render masked output, and generate report artifacts."""

from __future__ import annotations

import argparse
import json
import math
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import cv2
import numpy as np
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

DEFAULT_DETECTOR_CONFIG = {
    "luminanceDeltaThreshold": 0.11,
    "redDeltaThreshold": 0.18,
    "minCoverageThreshold": 0.01,
    "eventMergeGapSeconds": 1,
    "confidenceThreshold": 0.55,
}


@dataclass
class FlashHit:
    frame_idx: int
    t_ms: int
    severity: float
    confidence: float
    coverage: float
    is_red: bool
    region: Tuple[float, float, float, float]


@dataclass
class Event:
    event_id: str
    start_ms: int
    end_ms: int
    duration_ms: int
    event_type: str
    severity: float
    confidence: float
    coverage_pct: float
    region: Tuple[float, float, float, float]


def clamp(value: float, low: float, high: float) -> float:
    return max(low, min(value, high))


def sigmoid(value: float) -> float:
    return 1.0 / (1.0 + math.exp(-value))


def read_manifest(path: Path) -> Dict:
    with path.open("r", encoding="utf-8") as handle:
        return json.load(handle)


def write_manifest(path: Path, manifest: Dict) -> None:
    manifest["updatedAt"] = __import__("datetime").datetime.utcnow().isoformat() + "Z"
    temp_path = path.with_suffix(".tmp")
    with temp_path.open("w", encoding="utf-8") as handle:
        json.dump(manifest, handle, indent=2)
    temp_path.replace(path)


def update_state(
    path: Path,
    manifest: Dict,
    *,
    status: str,
    stage: str,
    progress: int,
    error: Optional[str] = None,
) -> Dict:
    manifest["status"] = status
    manifest["stage"] = stage
    manifest["progressPct"] = progress
    manifest["error"] = error
    write_manifest(path, manifest)
    return manifest


def merge_detector_config(manifest: Dict) -> Dict[str, float]:
    raw = manifest.get("config", {}).get("detector", {})
    merged = dict(DEFAULT_DETECTOR_CONFIG)

    if isinstance(raw, dict):
        for key, value in raw.items():
            if key not in merged:
                continue
            if isinstance(value, (int, float)) and not math.isnan(float(value)):
                merged[key] = float(value)

    merged["luminanceDeltaThreshold"] = clamp(merged["luminanceDeltaThreshold"], 0.01, 1.0)
    merged["redDeltaThreshold"] = clamp(merged["redDeltaThreshold"], 0.01, 2.0)
    merged["minCoverageThreshold"] = clamp(merged["minCoverageThreshold"], 0.0001, 1.0)
    merged["eventMergeGapSeconds"] = clamp(merged["eventMergeGapSeconds"], 0.0, 10.0)
    merged["confidenceThreshold"] = clamp(merged["confidenceThreshold"], 0.0, 1.0)

    return merged


def detect_flashes(
    input_path: Path,
    detector_config: Dict[str, float],
) -> Tuple[Dict, List[FlashHit], List[Dict]]:
    cap = cv2.VideoCapture(str(input_path))
    if not cap.isOpened():
        raise RuntimeError(f"Unable to open video: {input_path}")

    fps = cap.get(cv2.CAP_PROP_FPS)
    if not fps or fps <= 0:
        fps = 30.0
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    frame_count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    duration_ms = int((frame_count / fps) * 1000) if frame_count > 0 else 0

    prev_gray: Optional[np.ndarray] = None
    prev_luminance: Optional[float] = None
    prev_red_ratio: Optional[float] = None

    flash_hits: List[FlashHit] = []
    per_second: Dict[int, Dict[str, float]] = {}

    frame_idx = 0
    kernel = np.ones((3, 3), np.uint8)

    lum_threshold = detector_config["luminanceDeltaThreshold"]
    red_threshold = detector_config["redDeltaThreshold"]
    min_coverage = detector_config["minCoverageThreshold"]
    confidence_threshold = detector_config["confidenceThreshold"]

    while True:
        ok, frame = cap.read()
        if not ok:
            break

        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        luminance = float(np.mean(gray) / 255.0)

        b, g, r = cv2.split(frame)
        red_ratio = float(np.mean(r) / (np.mean(g) + np.mean(b) + 1e-6))

        second_key = int(frame_idx / fps)
        if second_key not in per_second:
            per_second[second_key] = {
                "severity": 0.0,
                "confidence": 0.0,
            }

        if prev_gray is not None and prev_luminance is not None and prev_red_ratio is not None:
            lum_delta = abs(luminance - prev_luminance)
            red_delta = abs(red_ratio - prev_red_ratio)

            diff = cv2.absdiff(gray, prev_gray)
            _, thresh = cv2.threshold(diff, 35, 255, cv2.THRESH_BINARY)
            thresh = cv2.morphologyEx(thresh, cv2.MORPH_OPEN, kernel)
            thresh = cv2.morphologyEx(thresh, cv2.MORPH_CLOSE, kernel)

            contours, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

            largest_area = 0.0
            region = (0.0, 0.0, 1.0, 1.0)
            for contour in contours:
                area = float(cv2.contourArea(contour))
                if area > largest_area:
                    x, y, w, h = cv2.boundingRect(contour)
                    largest_area = area
                    region = (
                        x / max(width, 1),
                        y / max(height, 1),
                        w / max(width, 1),
                        h / max(height, 1),
                    )

            coverage = clamp(largest_area / max(float(width * height), 1.0), 0.0, 1.0)

            severity = clamp(max(lum_delta * 2.2, red_delta * 1.8, coverage * 3.0), 0.0, 1.0)
            confidence = clamp(
                sigmoid((lum_delta - 0.08) * 12 + (red_delta - 0.11) * 10 + (coverage - 0.012) * 20),
                0.0,
                1.0,
            )

            per_second[second_key]["severity"] = max(per_second[second_key]["severity"], severity)
            per_second[second_key]["confidence"] = max(per_second[second_key]["confidence"], confidence)

            rule_general = lum_delta >= lum_threshold and coverage >= min_coverage
            rule_red = red_delta >= red_threshold and red_ratio >= 1.08
            is_flash = (rule_general or rule_red) or (
                confidence >= confidence_threshold and coverage >= min_coverage
            )

            if is_flash:
                flash_hits.append(
                    FlashHit(
                        frame_idx=frame_idx,
                        t_ms=int((frame_idx / fps) * 1000),
                        severity=severity,
                        confidence=confidence,
                        coverage=coverage,
                        is_red=rule_red,
                        region=region,
                    )
                )

        prev_gray = gray
        prev_luminance = luminance
        prev_red_ratio = red_ratio
        frame_idx += 1

    cap.release()

    graph_points: List[Dict] = []
    for second in range(max(1, int(math.ceil(duration_ms / 1000.0)))):
        metrics = per_second.get(second, {"severity": 0.0, "confidence": 0.0})
        graph_points.append(
            {
                "tMs": second * 1000,
                "severity": round(float(metrics["severity"]), 4),
                "confidence": round(float(metrics["confidence"]), 4),
                "activeEventId": None,
            }
        )

    metadata = {
        "fps": fps,
        "width": width,
        "height": height,
        "frameCount": frame_count,
        "durationMs": duration_ms,
    }

    return metadata, flash_hits, graph_points


def consolidate_events(
    hits: List[FlashHit],
    fps: float,
    duration_ms: int,
    merge_gap_seconds: float,
) -> List[Event]:
    if not hits:
        return []

    hits_by_second: Dict[int, List[FlashHit]] = {}
    for hit in hits:
        second = int(hit.t_ms / 1000)
        hits_by_second.setdefault(second, []).append(hit)

    hazard_seconds = sorted([sec for sec, sec_hits in hits_by_second.items() if len(sec_hits) >= 3])
    if not hazard_seconds:
        return []

    grouped_seconds: List[Tuple[int, int]] = []
    start = hazard_seconds[0]
    end = hazard_seconds[0]
    allowed_bridge = max(0, int(round(merge_gap_seconds)))

    for sec in hazard_seconds[1:]:
        if sec <= end + allowed_bridge + 1:
            end = sec
            continue
        grouped_seconds.append((start, end))
        start, end = sec, sec
    grouped_seconds.append((start, end))

    events: List[Event] = []
    for index, (sec_start, sec_end) in enumerate(grouped_seconds, start=1):
        relevant_hits = [
            hit
            for hit in hits
            if sec_start <= int(hit.t_ms / 1000) <= sec_end
        ]
        if not relevant_hits:
            continue

        start_ms = min(hit.t_ms for hit in relevant_hits)
        end_ms = min(duration_ms, max(hit.t_ms for hit in relevant_hits) + int(1000 / max(fps, 1.0)))

        min_x = min(hit.region[0] for hit in relevant_hits)
        min_y = min(hit.region[1] for hit in relevant_hits)
        max_x = max(hit.region[0] + hit.region[2] for hit in relevant_hits)
        max_y = max(hit.region[1] + hit.region[3] for hit in relevant_hits)

        region = (
            clamp(min_x, 0.0, 1.0),
            clamp(min_y, 0.0, 1.0),
            clamp(max_x - min_x, 0.05, 1.0),
            clamp(max_y - min_y, 0.05, 1.0),
        )

        red_hits = sum(1 for hit in relevant_hits if hit.is_red)
        event_type = "red" if red_hits / max(len(relevant_hits), 1) >= 0.4 else "general"

        events.append(
            Event(
                event_id=f"event-{index}",
                start_ms=start_ms,
                end_ms=end_ms,
                duration_ms=max(0, end_ms - start_ms),
                event_type=event_type,
                severity=round(max(hit.severity for hit in relevant_hits), 4),
                confidence=round(max(hit.confidence for hit in relevant_hits), 4),
                coverage_pct=round(max(hit.coverage for hit in relevant_hits) * 100.0, 3),
                region=region,
            )
        )

    return events


def render_safe_video(
    input_path: Path,
    output_path: Path,
    events: List[Event],
    fps: float,
    frame_size: Tuple[int, int],
    warning_lead_seconds: int,
) -> None:
    output_path.parent.mkdir(parents=True, exist_ok=True)

    width, height = frame_size
    temp_video = output_path.with_name(f"{output_path.stem}.videoonly.mp4")

    cap = cv2.VideoCapture(str(input_path))
    if not cap.isOpened():
        raise RuntimeError("Failed to open input for rendering")

    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    writer = cv2.VideoWriter(str(temp_video), fourcc, max(fps, 1.0), (width, height))
    if not writer.isOpened():
        cap.release()
        raise RuntimeError("Failed to create output video writer")

    warning_ms = max(1, warning_lead_seconds) * 1000

    def fit_text_scale(
        text: str,
        *,
        max_width: int,
        font_face: int,
        thickness: int,
        initial_scale: float,
        min_scale: float = 0.45,
    ) -> Tuple[float, Tuple[int, int]]:
        scale = max(initial_scale, min_scale)
        while scale >= min_scale:
            size, _ = cv2.getTextSize(text, font_face, scale, thickness)
            if size[0] <= max_width:
                return scale, size
            scale -= 0.05

        final_size, _ = cv2.getTextSize(text, font_face, min_scale, thickness)
        return min_scale, final_size

    def draw_warning_overlay(frame: np.ndarray, seconds_left: int) -> np.ndarray:
        supersample = 2
        ss_width = width * supersample
        ss_height = height * supersample
        frame_ss = cv2.resize(frame, (ss_width, ss_height), interpolation=cv2.INTER_CUBIC)
        overlay = frame_ss.copy()
        cv2.rectangle(overlay, (0, 0), (ss_width, ss_height), (0, 0, 0), thickness=-1)
        frame_ss = cv2.addWeighted(overlay, 0.58, frame_ss, 0.42, 0)

        panel_w = int(ss_width * 0.9)
        panel_h = int(ss_height * 0.32)
        panel_x = max(0, (ss_width - panel_w) // 2)
        panel_y = max(0, (ss_height - panel_h) // 2)
        cv2.rectangle(
            frame_ss,
            (panel_x, panel_y),
            (panel_x + panel_w, panel_y + panel_h),
            (10, 24, 46),
            thickness=-1,
        )
        cv2.rectangle(
            frame_ss,
            (panel_x, panel_y),
            (panel_x + panel_w, panel_y + panel_h),
            (84, 164, 255),
            thickness=max(2, supersample * 2),
        )

        headline = "FLASH HAZARD WARNING"
        subline = f"Masking starts in {seconds_left} second{'s' if seconds_left != 1 else ''}"

        font_face = cv2.FONT_HERSHEY_SIMPLEX
        headline_thickness = max(3, supersample * 2)
        subline_thickness = max(2, supersample * 2)
        headline_scale, headline_size = fit_text_scale(
            headline,
            max_width=int(panel_w * 0.86),
            font_face=font_face,
            thickness=headline_thickness,
            initial_scale=max(1.1, ss_width / 920.0),
            min_scale=0.7,
        )
        subline_scale, subline_size = fit_text_scale(
            subline,
            max_width=int(panel_w * 0.82),
            font_face=font_face,
            thickness=subline_thickness,
            initial_scale=max(0.95, ss_width / 1100.0),
            min_scale=0.55,
        )

        headline_x = panel_x + (panel_w - headline_size[0]) // 2
        headline_y = panel_y + int(panel_h * 0.45)
        subline_x = panel_x + (panel_w - subline_size[0]) // 2
        subline_y = headline_y + int(max(28, headline_size[1] * 1.8))

        cv2.putText(
            frame_ss,
            headline,
            (headline_x, headline_y),
            font_face,
            headline_scale,
            (8, 12, 22),
            headline_thickness + 2,
            cv2.LINE_AA,
        )
        cv2.putText(
            frame_ss,
            headline,
            (headline_x, headline_y),
            font_face,
            headline_scale,
            (245, 245, 245),
            headline_thickness,
            cv2.LINE_AA,
        )
        cv2.putText(
            frame_ss,
            subline,
            (subline_x, subline_y),
            font_face,
            subline_scale,
            (8, 12, 22),
            subline_thickness + 2,
            cv2.LINE_AA,
        )
        cv2.putText(
            frame_ss,
            subline,
            (subline_x, subline_y),
            font_face,
            subline_scale,
            (198, 226, 255),
            subline_thickness,
            cv2.LINE_AA,
        )

        return cv2.resize(frame_ss, (width, height), interpolation=cv2.INTER_AREA)

    while True:
        ok, frame = cap.read()
        if not ok:
            break

        t_ms = int(cap.get(cv2.CAP_PROP_POS_MSEC))
        warning_seconds_left: Optional[int] = None

        for event in events:
            if event.start_ms <= t_ms <= event.end_ms:
                x = int(event.region[0] * width)
                y = int(event.region[1] * height)
                w = int(event.region[2] * width)
                h = int(event.region[3] * height)

                if w <= 0 or h <= 0:
                    x, y, w, h = 0, 0, width, height

                cv2.rectangle(frame, (x, y), (x + w, y + h), (0, 0, 0), thickness=-1)

            if event.start_ms - warning_ms <= t_ms < event.start_ms:
                seconds_left = max(1, math.ceil((event.start_ms - t_ms) / 1000.0))
                if warning_seconds_left is None:
                    warning_seconds_left = seconds_left
                else:
                    warning_seconds_left = min(warning_seconds_left, seconds_left)

        if warning_seconds_left is not None:
            frame = draw_warning_overlay(frame, warning_seconds_left)

        writer.write(frame)

    writer.release()
    cap.release()

    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        cmd = [
            ffmpeg,
            "-y",
            "-i",
            str(temp_video),
            "-i",
            str(input_path),
            "-map",
            "0:v:0",
            "-map",
            "1:a:0?",
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-crf",
            "22",
            "-c:a",
            "aac",
            "-shortest",
            str(output_path),
        ]
        result = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if result.returncode == 0:
            temp_video.unlink(missing_ok=True)
            return

    shutil.copyfile(temp_video, output_path)
    temp_video.unlink(missing_ok=True)


def generate_pdf_report(
    output_pdf: Path,
    source_name: str,
    metadata: Dict,
    events: List[Event],
) -> None:
    output_pdf.parent.mkdir(parents=True, exist_ok=True)
    doc = canvas.Canvas(str(output_pdf), pagesize=letter)
    width, height = letter

    y = height - 48
    doc.setFont("Helvetica-Bold", 18)
    doc.drawString(50, y, "SafeView Flash Hazard Report")

    y -= 26
    doc.setFont("Helvetica", 11)
    doc.drawString(50, y, f"Source: {source_name}")
    y -= 16
    doc.drawString(50, y, f"Resolution: {metadata['width']}x{metadata['height']} @ {metadata['fps']:.2f} fps")
    y -= 16
    doc.drawString(50, y, f"Duration: {metadata['durationMs'] / 1000.0:.2f}s")
    y -= 24

    verdict = "FAIL" if events else "PASS"
    doc.setFont("Helvetica-Bold", 12)
    doc.drawString(50, y, f"Compliance verdict (WCAG + red flash heuristic): {verdict}")

    y -= 28
    doc.setFont("Helvetica-Bold", 11)
    doc.drawString(50, y, "Events")
    y -= 18
    doc.setFont("Helvetica", 10)

    header = "#   Start(s)   End(s)   Type     Severity   Confidence   Coverage(%)"
    doc.drawString(50, y, header)
    y -= 12
    doc.line(50, y, width - 50, y)
    y -= 14

    if not events:
        doc.drawString(50, y, "No hazardous flash events detected.")
    else:
        for idx, event in enumerate(events, start=1):
            row = (
                f"{idx:<3} {event.start_ms / 1000.0:<9.2f} {event.end_ms / 1000.0:<7.2f} "
                f"{event.event_type:<8} {event.severity:<8.3f} {event.confidence:<11.3f} {event.coverage_pct:<7.2f}"
            )
            doc.drawString(50, y, row)
            y -= 14
            if y < 60:
                doc.showPage()
                y = height - 48
                doc.setFont("Helvetica", 10)

    doc.showPage()
    doc.save()


def attach_events_to_graph(graph_points: List[Dict], events: List[Event]) -> List[Dict]:
    for point in graph_points:
        t_ms = point["tMs"]
        active = None
        for event in events:
            if event.start_ms <= t_ms <= event.end_ms:
                active = event.event_id
                break
        point["activeEventId"] = active
    return graph_points


def build_summary(events: List[Event]) -> Dict:
    total_hazard_ms = sum(event.duration_ms for event in events)
    max_severity = max((event.severity for event in events), default=0.0)
    return {
        "totalEvents": len(events),
        "totalHazardMs": total_hazard_ms,
        "maxSeverity": round(max_severity, 4),
        "complianceVerdict": "fail" if events else "pass",
    }


def run(manifest_path: Path) -> None:
    manifest = read_manifest(manifest_path)

    output_video_path = manifest_path.parent.parent / "output" / f"{manifest['id']}.mp4"
    report_pdf_path = manifest_path.parent.parent / "reports" / f"{manifest['id']}.pdf"
    graph_json_path = manifest_path.parent.parent / "graphs" / f"{manifest['id']}.json"

    try:
        detector_config = merge_detector_config(manifest)

        manifest = update_state(
            manifest_path,
            manifest,
            status="processing",
            stage="detecting",
            progress=20,
            error=None,
        )

        source_path = Path(manifest["sourcePath"]).resolve()
        if not source_path.exists():
            raise RuntimeError(f"Input file missing: {source_path}")

        metadata, hits, graph_points = detect_flashes(source_path, detector_config)
        events = consolidate_events(
            hits,
            metadata["fps"],
            metadata["durationMs"],
            detector_config["eventMergeGapSeconds"],
        )
        graph_points = attach_events_to_graph(graph_points, events)

        manifest = update_state(
            manifest_path,
            manifest,
            status="processing",
            stage="rendering",
            progress=62,
            error=None,
        )

        render_safe_video(
            source_path,
            output_video_path,
            events,
            metadata["fps"],
            (metadata["width"], metadata["height"]),
            int(manifest.get("config", {}).get("warningLeadSeconds", 3)),
        )

        manifest = update_state(
            manifest_path,
            manifest,
            status="processing",
            stage="reporting",
            progress=82,
            error=None,
        )

        generate_pdf_report(report_pdf_path, manifest["sourceFilename"], metadata, events)

        graph_payload = {
            "video": metadata,
            "points": graph_points,
            "events": [
                {
                    "id": event.event_id,
                    "startMs": event.start_ms,
                    "endMs": event.end_ms,
                    "type": event.event_type,
                    "severity": event.severity,
                    "confidence": event.confidence,
                }
                for event in events
            ],
        }
        graph_json_path.parent.mkdir(parents=True, exist_ok=True)
        with graph_json_path.open("w", encoding="utf-8") as handle:
            json.dump(graph_payload, handle, indent=2)

        summary = build_summary(events)
        manifest["events"] = [
            {
                "id": event.event_id,
                "startMs": event.start_ms,
                "endMs": event.end_ms,
                "durationMs": event.duration_ms,
                "type": event.event_type,
                "severity": event.severity,
                "confidence": event.confidence,
                "coveragePct": event.coverage_pct,
                "region": {
                    "x": round(event.region[0], 4),
                    "y": round(event.region[1], 4),
                    "w": round(event.region[2], 4),
                    "h": round(event.region[3], 4),
                },
            }
            for event in events
        ]
        manifest["summary"] = summary
        manifest["graph"] = graph_points
        manifest["artifacts"] = {
            "safeVideoPath": str(output_video_path),
            "reportPdfPath": str(report_pdf_path),
            "graphJsonPath": str(graph_json_path),
        }

        update_state(
            manifest_path,
            manifest,
            status="completed",
            stage="done",
            progress=100,
            error=None,
        )
    except Exception as exc:  # pylint: disable=broad-except
        manifest["error"] = str(exc)
        update_state(
            manifest_path,
            manifest,
            status="failed",
            stage="failed",
            progress=100,
            error=str(exc),
        )


def parse_args(argv: List[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="SafeView worker")
    parser.add_argument("--manifest", required=True, help="Path to job manifest JSON")
    return parser.parse_args(argv)


def main(argv: List[str]) -> int:
    args = parse_args(argv)
    manifest_path = Path(args.manifest).resolve()
    if not manifest_path.exists():
        print(f"Manifest not found: {manifest_path}", file=sys.stderr)
        return 1

    run(manifest_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
