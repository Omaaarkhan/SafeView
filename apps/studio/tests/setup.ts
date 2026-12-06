import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { loadSafeViewCore } from '@safeview/web-engine';
import { setCoreFactory } from '../src/lib/core';
import { installCanvasMock } from './canvasMock';

// The real WASM core, loaded from disk (no fetch in jsdom).
const require = createRequire(import.meta.url);
const wasmPath = require.resolve('@safeview/web-engine/assets/safeview-core.wasm');
const wasmModule = new WebAssembly.Module(readFileSync(wasmPath));
setCoreFactory((preset) => loadSafeViewCore({ module: wasmModule, preset }));

installCanvasMock();

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
