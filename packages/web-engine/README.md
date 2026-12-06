# @safeview/web-engine

The browser engine shared by `apps/studio` and `apps/extension`. It analyzes frames with
`safeview-core.wasm` (14 KB), holds them in a lookahead delay queue, renders them
through a WebGL2 port of the Rust `SmartDampFilter`, and delays the audio by the same
amount so lip sync holds.

```ts
import { VideoGuard, loadSafeViewCore } from '@safeview/web-engine';

// Vite: the default asset URL (new URL('../assets/safeview-core.wasm', import.meta.url)) just works.
// MV3:  loadSafeViewCore({ url: chrome.runtime.getURL('safeview-core.wasm') })
const guard = await VideoGuard.create(video, {
  mode: 'smart-damp',
  lookaheadMs: 400,
  onTelemetry: (t) => console.log(t.status, t.hazardLevel, t.dampingStrength),
});
video.parentElement!.append(guard.canvas); // caller positions the output canvas over the video
```

| Module | Purpose |
| --- | --- |
| `wasm.ts` | `loadSafeViewCore`, `SafeViewCore` (zero-copy views over the 13-function ABI) |
| `lookahead.ts` | `LookaheadQueue`: a wall-clock delay queue that mirrors `LookaheadPipeline` |
| `smartDamp.ts` | `SmartDampCpu`: the CPU reference that the shader implements |
| `renderer.ts` | `SafeViewRenderer` (WebGL2 with a 2D fallback) and `drawHeatmapOverlay` |
| `audioSync.ts` | `AudioDelaySync`: one Web Audio graph per media element, held in a `WeakMap` |
| `videoGuard.ts` | `VideoGuard`: rVFC capture → WASM → queue → renderer, plus audio sync |
| `fileAuditor.ts` | `auditVideoFrames`, `auditVideoElement`, `formatAuditReportHtml` |
| `synthetic.ts` | The 6 ground-truth scenarios: rasterizer, canvas drawer, and audio markers |

Frame ownership: `LookaheadQueue.push()` always takes ownership of the frame. The queue
closes frames when they are rejected, evicted by the 64-frame cap, flushed, or disposed,
and also after a `consumeReady()` callback returns. A frame you get from `pop()` or
`drain()` belongs to you, so you must close it.

If Vite ever pre-bundles this package, add `optimizeDeps: { exclude: ['@safeview/web-engine'] }`
to keep the WASM `import.meta.url` reference intact.
