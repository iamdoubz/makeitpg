import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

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
  ],
});
