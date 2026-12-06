import { copyFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { writeIcon } from './icons.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const wasm = fileURLToPath(new URL('../../../packages/web-engine/assets/safeview-core.wasm', import.meta.url));
const dist = join(root, 'dist');
const stage = await mkdtemp(join(root, '.dist-'));
const iconSize = [16, 32, 48, 128];

try {
  const icons = join(stage, 'icons');
  await mkdir(icons);
  await Promise.all([
    build({
      absWorkingDir: root,
      entryPoints: ['src/content.ts', 'src/background.ts', 'src/popup.ts'],
      outdir: stage,
      bundle: true,
      minify: true,
      format: 'iife',
      platform: 'browser',
      target: ['chrome121', 'firefox121'],
      // Content passes the explicit extension URL. Preserve a valid URL in the bundled engine's fallback.
      define: { 'import.meta.url': 'globalThis.location.href' },
      legalComments: 'none',
      logLevel: 'info',
    }),
    copyFile(join(root, 'manifest.json'), join(stage, 'manifest.json')),
    copyFile(join(root, 'src', 'popup.html'), join(stage, 'popup.html')),
    copyFile(join(root, 'src', 'popup.css'), join(stage, 'popup.css')),
    copyFile(wasm, join(stage, 'safeview-core.wasm')),
    ...iconSize.map((size) => writeIcon(join(icons, `${size}.png`), size)),
  ]);
  await rm(dist, { recursive: true, force: true });
  await rename(stage, dist);
  console.log(`Built SafeView extension at ${dist}`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
