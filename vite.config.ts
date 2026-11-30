import { defineConfig, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip, brotliCompress, constants } from 'node:zlib';

/**
 * Writes `file.gz` and `file.br` next to every compressible file in dist/, at max compression, so the server can send
 * them as-is (nginx: gzip_static / brotli_static) instead of compressing on every request. Runs after the PWA plugin
 * so sw.js is included. Skips files that don't shrink by at least 5%.
 */
function precompress(): Plugin {
  const gz = promisify(gzip), br = promisify(brotliCompress);
  return {
    name: 'precompress',
    apply: 'build',
    closeBundle: {
      sequential: true,
      order: 'post',
      async handler() {
        const files = (await readdir('dist', { recursive: true })).filter(f => /\.(html|js|mjs|css|wasm|json|svg|webmanifest|txt)$/.test(f));
        await Promise.all(files.map(async f => {
          const p = join('dist', f), raw = await readFile(p);
          const out = await Promise.all([
            gz(raw, { level: 9 }),
            br(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
          ]);
          await Promise.all(['.gz', '.br'].map((ext, i) => out[i].length < raw.length * 0.95 && writeFile(p + ext, out[i])));
        }));
      },
    },
  };
}

// Multithreaded WASM needs SharedArrayBuffer -> cross-origin isolation. Production server must send these too (see README).
const headers = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };

export default defineConfig({
  server: { headers },
  preview: { headers },
  worker: { format: 'es' },
  build: { target: 'es2022' },
  optimizeDeps: { exclude: ['onnxruntime-web', '@huggingface/transformers'] },
  plugins: [
    VitePWA({
      registerType: 'prompt', // never auto-reload mid-review; new version activates once all tabs close
      manifest: {
        name: 'Make it PG',
        short_name: 'Make it PG',
        description: 'Make clean versions of explicit songs in your browser.',
        theme_color: '#0b1324',
        background_color: '#ffffff',
        icons: [192, 512].map(n => ({ src: `icon-${n}.png`, sizes: `${n}x${n}`, type: 'image/png' })),
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,png,wasm,mjs,woff2}'],
        maximumFileSizeToCacheInBytes: 40 * 1024 * 1024, // ORT wasm is ~27MB
        // Models are cached by the app itself (Cache Storage), not the SW.
      },
    }),
    precompress(), // after VitePWA: needs sw.js
  ],
});
