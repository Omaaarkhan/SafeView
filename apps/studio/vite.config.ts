import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  // Relative base so the static build works from any path (GitHub Pages, file shares, …).
  base: './',
  plugins: [react()],
  // Keep the engine out of esbuild pre-bundling: its `new URL('../assets/safeview-core.wasm',
  // import.meta.url)` and our `?url` import must resolve against the real package files.
  optimizeDeps: { exclude: ['@safeview/web-engine'] },
  build: {
    target: 'es2022',
    sourcemap: true,
    // Never inline the WASM core as a data: URI; ship it as a hashed asset (streamed, cacheable).
    assetsInlineLimit: (file) => (file.endsWith('.wasm') ? false : undefined),
  },
  server: { host: '127.0.0.1', port: 5173 },
});
