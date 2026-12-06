# SafeView

Real-time, local-first photosensitivity detection and mitigation for streaming and local video.

**Live Studio:** [safeview-studio.vercel.app](https://safeview-studio.vercel.app) — real-time split-screen WebGL2 Guard and 60 fps offline MP4/WebM auditor in your browser (starts paused with a flashing-lights consent prompt; zero uploads).

![SafeView Studio demo: the unprotected and guarded video drawn in ASCII characters, with brightness traces showing an 8 Hz strobe going in and a steady picture coming out](docs/images/studio-live-guard.png)

*Static screenshot (no flashing): Live Split-Screen Guard damping an 8 Hz isoluminant red/cyan flash to `0.0 flashes/s (SAFE)` in real time via WebGL2 Smart Damp and a 400 ms lookahead buffer.*

SafeView pairs a zero-dependency **Rust → WebAssembly** ITU-R BT.1702-3 / WCAG 2.3.1 analyzer (**14 KB raw / 7.4 KB gzipped**) with a **400 ms lookahead ring buffer**, **WebGL2 temporal slew-rate clamping ("Smart Damp")**, and lockstep **Web Audio `DelayNode` lip-sync**—so hazardous strobes are damped *before* they reach the screen, with zero cloud servers, zero video uploads, and zero tracking.

> **Scope & Safety Notice:** SafeView is an open-source engineering tool implementing ITU-R BT.1702-3 and WCAG 2.3.1 SDR luminance and CIE 1976 UCS saturated-red screening heuristics. It is **not** a certified medical device and cannot guarantee complete protection against photosensitive seizures (including HDR content, spatial stripe patterns, or viewing-distance geometry).

## What’s in the Workspace

| Package | Purpose |
| --- | --- |
| [`crates/safeview-core`](crates/safeview-core) | `#![no_std]` Rust analyzer (`48×27` grid, multi-frame luminance transition accumulation, CIE 1976 UCS `(u', v')` saturated-red detection, coherent-sign camera-pan rejection, `24×14` local-window area pooling with a ~12.5% screen floor, lookahead mitigation planner, and reference `SmartDampFilter`). Compiles to both native Rust and `wasm32-unknown-unknown`. |
| [`crates/safeview-cli`](crates/safeview-cli) | Native CLI that streams local video files from `ffmpeg` into `safeview-core` at their native frame timestamps by default (`--json` or terminal summary; optional `--fps`) and runs the built-in `--benchmark` suite. |
| [`packages/web-engine`](packages/web-engine) | Shared browser runtime (`@safeview/web-engine`): WASM loader, `LookaheadQueue` with strict `VideoFrame.close()` VRAM hygiene, WebGL2 exact `Smart Damp` / `Soft Dim` / `Blackout` renderer (with an approximate Canvas 2D fallback), `AudioDelaySync`, `VideoGuard`, offline `fileAuditor`, and synthetic signal generator. |
| [`apps/studio`](apps/studio) | Static React + Vite web app ([live on Vercel](https://safeview-studio.vercel.app)) with a live split-screen **Raw vs. Guarded** playground (real-time closed-loop proof + spatial heatmap + synced audio clicks) and an offline local MP4/WebM auditor (60 fps default sampling) with JSON & printable HTML report export. |
| [`apps/extension`](apps/extension) | Manifest V3 browser extension (Chrome / Edge / Firefox) protecting YouTube, Twitch, Vimeo, and local `<video>` playback locally, shielding supported playback through lookahead warm-up and seeks, with DRM/CORS graceful handling and a minimal popup HUD. |

## How It Works

```text
<video> (hidden visually while shielded)
  ├── Audio ──▶ MediaElementAudioSourceNode ──▶ DelayNode (~400 ms) ──▶ Speakers
  └── requestVideoFrameCallback
        ├── Leading edge (t + 400 ms): 48×27 downsample ──▶ Rust/WASM safeview-core
        ├── Ring buffer (~15–25 VideoFrame GPU handles; strict .close() on eviction)
        └── Trailing edge (t): full-res GPU texture ──▶ WebGL2 Smart Damp ──▶ Overlay <canvas>
```

**Three mitigation modes:**
- **Smart Damp (default):** Linear-light anchored luminance slew-rate clamping (`MAX_ANCHORED_EXCURSION = 0.024`) + smooth saturated-red desaturation. Flattens strobes into a calm scene while passing clean video through bit-identically on WebGL2 (when WebGL2 is unavailable, the Canvas 2D fallback applies an approximate sRGB temporal blend).
- **Soft Dim:** Smooth brightness attenuation + red desaturation during hazardous bursts.
- **Blackout Shield:** Opaque dark veil for high-sensitivity viewing.

### Spatial Heatmap & Live Telemetry

![SafeView Studio hazard map: the flashing corner of the picture printed as digits, measured at 8.0 flashes/s in and 0.0 out](docs/images/studio-telemetry-heatmap.png)

*The 48×27 hazard grid isolating a strobe confined to 30% of the picture: flagged tiles print their intensity as digits, and the two traces below show eight seconds of measured brightness going in and coming out.*

### Offline File Auditor

![SafeView Studio file check: a failed video with its unsafe stretch marked on the brightness and flash-rate timeline](docs/images/studio-file-auditor.png)

*Local-only 60 fps file auditing with peak spatial heatmap inspection, clickable violation windows, Luminance & Risk timeline, and JSON / printable HTML report export.*

**Honest browser & privacy limits:**
- Standard MSE `blob:` streams on YouTube, Twitch, and Vimeo work locally. DRM-protected streams (Netflix, Disney+, Prime Video, rented movies) block pixel readback at the browser/OS level—SafeView detects EME blank readbacks without binding Web Audio and leaves native playback untouched.
- Because the Web Audio API permanently associates a `<video>` element with `MediaElementAudioSourceNode` once bound, SafeView defers audio binding until `AudioContext` is running and a clean frame reads back; if a page later reuses that same `<video>` element for a non-CORS cross-origin URL, Web Audio silences it and SafeView reports audio sync as unavailable.
- No video frames or telemetry ever leave the device. The browser extension stores only user preferences (mode, preset, lookahead, and per-site pause hostnames) via browser `storage.sync`. The native CLI reads local files only (`file:` input prefix).

## Ground-Truth & Closed-Loop Benchmark

Run `cargo run -p safeview-cli -- --benchmark` to verify all 28 synthetic ground-truth cases in SafeView's native Rust lookahead pipeline (`Standard` preset, 400 ms lookahead, fresh `Analyzer` re-evaluating the damped RGBA output):

- **18 / 18 hazardous clips caught** (4–25 Hz square strobes at 30/60 fps, 5–10 Hz smooth sine & triangle ramps, isoluminant red/green & red/cyan flashes, localized 15% & 30% strobes, opposing-phase halves at 5 Hz, and 2.2 Hz played at `2×` wall-clock speed): **2,279 raw hazard frames → 0 filtered hazard frames**.
- **10 / 10 clean clips untouched** (horizontal/vertical checkerboard & bar camera pans, 1.5 & 2.5 Hz slow pulses, bright-to-bright shimmer above `Y = 0.80`, single hard scene cut, 8% localized sparkle, slow fade): **0 false positives, 0 bytes modified**.

## Quick Start

### Prerequisites
- **Node.js 20+**
- **Rust toolchain** pinned in [`rust-toolchain.toml`](rust-toolchain.toml) with the `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`)
- **FFmpeg** (optional, only for `safeview-cli <local-video-path>`)

### Build & Test Everything

```sh
npm install
npm run build        # compiles WASM, web-engine, studio, and extension
npm test             # runs cargo test + all Vitest suites
```

### Run SafeView Studio Locally

```sh
npm run dev:studio   # http://127.0.0.1:5173
```

### Load the Browser Extension

1. Build the extension: `npm run build:wasm && npm run build:engine && npm run build:extension`
2. **Chrome / Edge:** Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `apps/extension/dist`.
3. **Firefox (140+):** Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and select `apps/extension/dist/manifest.json`.
4. Open a YouTube, Twitch, or Vimeo video (or local file after enabling file URL access) and click the SafeView toolbar icon to switch modes, sensitivity, or lookahead delay.

### Audit a Video from the Command Line

```sh
cargo run -p safeview-cli -- --benchmark
cargo run -p safeview-cli -- path/to/video.mp4 --preset standard
cargo run -p safeview-cli -- path/to/video.mp4 --json
cargo run -p safeview-cli -- path/to/video.mp4 --fps 60   # optional resampling
```

## License

[MIT](LICENSE)
