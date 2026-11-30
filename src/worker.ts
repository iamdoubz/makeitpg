// Heavy lifting off the main thread: vocal separation, transcription, MP3 encoding.
import * as ort from 'onnxruntime-web/webgpu'; // same entry transformers.js uses -> one ORT instance
import { pipeline, env } from '@huggingface/transformers';
import { DemucsProcessor, CONSTANTS } from 'demucs-web';
import { Mp3Encoder } from '@breezystack/lamejs';
import ortMjs from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import ortWasm from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import { toInt16 } from './audio.ts';

// Self-host ORT's wasm instead of jsDelivr: works offline, no third-party CDN.
ort.env.wasm.wasmPaths = { mjs: ortMjs, wasm: ortWasm };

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

let demucs: DemucsProcessor | null = null;
async function separate({ left, right }: { left: Float32Array; right: Float32Array }) {
  if (!demucs) {
    demucs = new DemucsProcessor({ ort, onProgress: ({ progress: p }: any) => progress('Separating vocals', p) });
    const model = await cachedFetch(CONSTANTS.DEFAULT_MODEL_URL, 'Downloading vocal model (~172MB, once)');
    progress('Loading vocal model');
    await demucs.loadModel(model);
  }
  progress('Separating vocals', 0);
  const { vocals } = await demucs.separate(left, right);
  return [vocals.left, vocals.right];
}

let asr: any = null, asrSize = '';
async function transcribe({ audio, size }: { audio: Float32Array; size: string }) {
  if (asrSize !== size) {
    const gpu = await gpuReady;
    const files = new Map<string, number>();
    const dtype = !gpu ? 'q8' : { encoder_model: gpu.features.has('shader-f16') ? 'fp16' : 'fp32', decoder_model_merged: 'q4' };
    asr = await pipeline('automatic-speech-recognition', `onnx-community/whisper-${size}.en_timestamped`, {
      device: gpu ? 'webgpu' : 'wasm',
      dtype: dtype as any,
      progress_callback: (p: any) => {
        if (p.status !== 'progress') return;
        files.set(p.file, p.progress / 100);
        progress(`Downloading speech model (${size}, once)`, [...files.values()].reduce((a, b) => a + b, 0) / files.size);
      },
    });
    asrSize = size;
  }
  const out = await withProgress(asr, audio.length / 16000, streamer => asr(audio, { return_timestamps: 'word', chunk_length_s: 30, stride_length_s: 5, streamer }));
  return (out.chunks ?? []).map((c: any) => ({ text: c.text, start: c.timestamp[0], end: c.timestamp[1] ?? c.timestamp[0] + 0.3 }));
}

/**
 * Transcription progress. The pipeline calls model.generate() once per 30s chunk (chunks start every 20s: 30s minus two
 * 5s overlaps), so wrapping it counts chunks exactly. Inside one chunk Whisper may take several passes, each picking up
 * where the last stopped; a streamer hears their timestamp tokens (<|12.34|>, relative to the pass start), and adding up
 * each pass's furthest timestamp says how far into the chunk it is. The bar never moves backwards.
 */
async function withProgress(asr: any, dur: number, run: (streamer: object) => Promise<any>) {
  const chunks = dur <= 30 ? 1 : Math.ceil((dur - 30) / 20) + 1, tsBegin: number = asr.tokenizer.timestamp_begin;
  let done = 0, base = 0, at = 0, shown = 0;
  const report = () => {
    const into = Math.min(1, (base + at) / Math.max(1, Math.min(30, dur - 20 * done)));
    shown = Math.max(shown, Math.min(1, (done + into) / chunks));
    progress('Transcribing vocals', shown);
  };
  const streamer = {
    put(ids: bigint[][]) { for (const t of ids[0] ?? []) if (Number(t) >= tsBegin) at = Math.max(at, (Number(t) - tsBegin) * 0.02); report(); },
    end() { base += at; at = 0; }, // one pass; the next continues from about here
  };
  const generate = asr.model.generate;
  asr.model.generate = async (...args: unknown[]) => {
    const r = await generate.apply(asr.model, args);
    done++; base = at = 0; report();
    return r;
  };
  progress('Transcribing vocals', 0);
  try { return await run(streamer); } finally { asr.model.generate = generate; }
}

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
