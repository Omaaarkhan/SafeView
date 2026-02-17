# UI Smoke Checklist

1. Open the app at `http://localhost:3000`.
2. Confirm upload form appears with warning lead slider.
3. Upload a valid `mp4` file and submit.
4. Confirm status bar moves from `Queued` to processing stages.
5. Confirm completed result shows:
- remediated video player
- PDF download link
- timeline graph
- event table
6. Confirm clicking timeline seeks the video.
7. Submit the same file twice and verify duplicate enqueue behavior (no duplicate processing).
8. Open devtools network tab and verify polling interval is ~5s.
