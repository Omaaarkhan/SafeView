#!/usr/bin/env python3
"""Generate a short synthetic flashing sample video for smoke tests."""

from __future__ import annotations

import argparse
from pathlib import Path

import cv2
import numpy as np


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Generate synthetic flash video")
    parser.add_argument("--out", required=True, help="Output .mp4 path")
    parser.add_argument("--seconds", type=int, default=4, help="Duration in seconds")
    parser.add_argument("--fps", type=int, default=24, help="Frames per second")
    parser.add_argument("--width", type=int, default=640)
    parser.add_argument("--height", type=int, default=360)
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    out_path = Path(args.out).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)

    writer = cv2.VideoWriter(
        str(out_path),
        cv2.VideoWriter_fourcc(*"mp4v"),
        args.fps,
        (args.width, args.height),
    )

    for index in range(args.seconds * args.fps):
        frame = np.zeros((args.height, args.width, 3), dtype=np.uint8)
        if index % 4 in (0, 1):
            frame[:] = (245, 245, 245)
            cv2.rectangle(frame, (180, 70), (460, 290), (0, 0, 255), -1)
        else:
            frame[:] = (10, 10, 12)
        writer.write(frame)

    writer.release()
    print(out_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
