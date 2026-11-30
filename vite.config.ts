import { defineConfig, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

// Multithreaded WASM needs SharedArrayBuffer -> cross-origin isolation. Production server must send these too (see README).
const headers = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };

/**
 * transformers.js 4.x word timestamps are one token late: the DTW drops every decoder-prompt row of the cross-attention,
 * but the last prompt row is the one that predicts the first word (OpenAI timing.py keeps it). So each word got the next
 * word's time, and censoring started at the end of the bad word. Keep that row; the extra row means no padding is needed.
 * Fails the build if the code changes, so an upgrade gets re-checked instead of silently going late again.
 */
function whisperWordTimingFix(): Plugin {
  const fixes: [string, string][] = [
    ['[num_input_ids, smoothedWeights.dims[2]]', '[num_input_ids - 1, smoothedWeights.dims[2]]'],
    ['if (jump_times.length > 0) {', 'if (jump_times.length > 0 && padded.length < timestampsShape[1]) {'],
  ];
  return {
    name: 'whisper-word-timing-fix',
    transform(code, id) {
      if (!/@huggingface[\\/]transformers[\\/]dist[\\/]/.test(id)) return;
      for (const [from, to] of fixes) {
        if (code.split(from).length !== 2) this.error(`whisper timing fix: expected one "${from}" in ${id}; re-check upstream`);
        code = code.replace(from, to);
      }
      return code;
    },
  };
}

export default defineConfig({
  server: { headers },
  preview: { headers },
  worker: { format: 'es', plugins: () => [whisperWordTimingFix()] }, // Whisper runs in the worker
  build: { target: 'es2022' },
  optimizeDeps: { exclude: ['onnxruntime-web', '@huggingface/transformers'] },
  plugins: [
    whisperWordTimingFix(),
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
