import { loadSafeViewCore, type Preset, type SafeViewCore } from '@safeview/web-engine';
// Emitted by Vite as a hashed asset next to the bundle (never inlined, see vite.config.ts).
import wasmUrl from '@safeview/web-engine/assets/safeview-core.wasm?url';

export type CoreFactory = (preset: Preset) => Promise<SafeViewCore>;

let compiled: Promise<WebAssembly.Module> | null = null;

/** Fetches and compiles `safeview-core.wasm` once; every analyzer instance shares the module. */
export function compileCoreModule(): Promise<WebAssembly.Module> {
  compiled ??= (async () => {
    const response = await fetch(wasmUrl);
    if (!response.ok) throw new Error(`Failed to fetch safeview-core.wasm (${response.status})`);
    if (typeof WebAssembly.compileStreaming === 'function') {
      try {
        return await WebAssembly.compileStreaming(response.clone());
      } catch {
        /* wrong MIME type on some static hosts: fall back to bytes */
      }
    }
    return WebAssembly.compile(await response.arrayBuffer());
  })();
  compiled.catch(() => {
    compiled = null; // allow a retry after a transient network failure
  });
  return compiled;
}

const defaultFactory: CoreFactory = async (preset) => loadSafeViewCore({ module: await compileCoreModule(), preset });

let factory: CoreFactory = defaultFactory;

/** A fresh, independent analyzer instance (one per stream: guard, proof loop, audit). */
export function createCore(preset: Preset = 'standard'): Promise<SafeViewCore> {
  return factory(preset);
}

/** Test seam: swap how cores are created (e.g. from bytes on disk). Pass `null` to restore. */
export function setCoreFactory(next: CoreFactory | null): void {
  factory = next ?? defaultFactory;
}
