// Heavy lifting off the main thread: vocal separation, transcription, MP3 encoding.
import * as ort from 'onnxruntime-web/webgpu'; // same entry transformers.js uses -> one ORT instance
import { env } from '@huggingface/transformers';
import { Mp3Encoder } from '@breezystack/lamejs';
import ortMjs from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import ortWasm from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import { toInt16 } from './audio.ts';
import { engine } from './engine.ts';

// Self-host ORT's wasm instead of jsDelivr: works offline, no third-party CDN.
ort.env.wasm.wasmPaths = { mjs: ortMjs, wasm: ortWasm };
// Otherwise transformers.js re-caches those files itself and loads ORT's script from a blob: URL, which a CSP without
// blob: in script-src blocks ("no available backend found"). The service worker already caches them for offline use.
env.useWasmCache = false;

const progress = (label: string, value?: number) => postMessage({ progress: { label, value } });
// Not a top-level await: a module worker drops messages that arrive before onmessage is assigned.
const gpuReady: Promise<any> = (navigator as any).gpu?.requestAdapter() ?? Promise.resolve(null);

async function cachedFetch(url: string, label: string): Promise<ArrayBuffer> {
  const cache = await caches.open('makeitpg-models');
  const hit = await cache.match(url);
  if (hit) return hit.arrayBuffer();
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Download failed: ${res.status} ${url}`);
  const total = +(res.headers.get('content-length') ?? 0), reader = res.body.getReader(), parts: Uint8Array[] = [];
  for (let got = 0; ;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    progress(label, total ? got / total : undefined);
  }
  const buf = await new Blob(parts as BlobPart[]).arrayBuffer();
  await cache.put(url, new Response(buf));
  return buf;
}

const { separate, transcribe } = engine({
  ort,
  providers: ['webgpu', 'wasm'],
  fetchModel: cachedFetch,
  progress,
  asr: async () => {
    const gpu = await gpuReady;
    return {
      device: gpu ? 'webgpu' : 'wasm',
      dtype: !gpu ? 'q8' : { encoder_model: gpu.features.has('shader-f16') ? 'fp16' : 'fp32', decoder_model_merged: 'q4' },
    };
  },
});

function mp3({ chs, sr, kbps }: { chs: Float32Array[]; sr: number; kbps: number }) {
  const enc = new Mp3Encoder(chs.length, sr, kbps), [l, r] = chs.map(toInt16), parts: Uint8Array[] = [];
  for (let i = 0; i < l.length; i += 1152 * 100) {
    parts.push(enc.encodeBuffer(l.subarray(i, i + 1152 * 100), r?.subarray(i, i + 1152 * 100)));
    progress('Encoding MP3', i / l.length);
  }
  parts.push(enc.flush());
  return new Blob(parts as BlobPart[], { type: 'audio/mpeg' });
}

const handlers: Record<string, (p: any) => Promise<unknown> | unknown> = { separate, transcribe, mp3 };
onmessage = async ({ data: { id, type, payload } }) => {
  try { postMessage({ id, result: await handlers[type](payload) }); }
  catch (e: any) { console.error(e); postMessage({ id, error: e?.message ?? String(e) }); }
};
