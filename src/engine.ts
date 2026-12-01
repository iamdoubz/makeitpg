// Vocal separation and transcription. Shared by the browser worker and the LAN server (server/index.ts): each side
// passes its own ONNX Runtime, model download/cache, devices and progress sink.
import { pipeline } from '@huggingface/transformers';
import { DemucsProcessor, CONSTANTS } from 'demucs-web';

export type Progress = (label: string, value?: number) => void;
export type Word = { text: string; start: number; end: number };

export interface EngineOptions {
  ort: unknown;
  /** ORT execution providers for the vocal model, e.g. ['webgpu', 'wasm'] or ['cuda']. */
  providers: string[];
  /** transformers.js device and dtype for Whisper. */
  asr: () => Promise<{ device: string; dtype: unknown }>;
  fetchModel: (url: string, label: string) => Promise<ArrayBuffer>;
  progress: Progress;
  /**
   * Free each model after use. The server sets it: ONNX Runtime's CUDA memory pool only grows, so after separating a
   * song the vocal model holds most of an 8 GB card and Whisper can't load. Costs a few seconds of reloading per song.
   */
  unload?: boolean;
}

export function engine({ ort, providers, asr: asrOptions, fetchModel, progress, unload = false }: EngineOptions) {
  let demucs: DemucsProcessor | null = null;
  async function loadVocalModel() {
    if (demucs) return;
    const d = new DemucsProcessor({ ort, sessionOptions: { executionProviders: providers }, onProgress: ({ progress: p }) => progress('Separating vocals', p) });
    const model = await fetchModel(CONSTANTS.DEFAULT_MODEL_URL, 'Downloading vocal model (~172MB, once)');
    progress('Loading vocal model');
    await d.loadModel(model);
    demucs = d; // only once it loaded, so a failed load can be retried
  }

  async function separate({ left, right }: { left: Float32Array; right: Float32Array }) {
    await loadVocalModel();
    progress('Separating vocals', 0);
    try {
      const { vocals } = await demucs!.separate(left, right);
      return [vocals.left, vocals.right];
    } finally {
      if (unload) { const d = demucs!; demucs = null; await d.session?.release(); }
    }
  }

  let asr: any = null, asrSize = '';
  async function transcribe({ audio, size }: { audio: Float32Array; size: string }): Promise<Word[]> {
    if (asrSize !== size) {
      const { device, dtype } = await asrOptions();
      const files = new Map<string, number>();
      asr = await pipeline('automatic-speech-recognition', `onnx-community/whisper-${size}.en_timestamped`, {
        device: device as any,
        dtype: dtype as any,
        progress_callback: (p: any) => {
          if (p.status !== 'progress') return;
          files.set(p.file, p.progress / 100);
          progress(`Downloading speech model (${size}, once)`, [...files.values()].reduce((a, b) => a + b, 0) / files.size);
        },
      });
      asrSize = size;
    }
    let out;
    try {
      out = await withProgress(asr, audio.length / 16000, progress, streamer => asr(audio, { return_timestamps: 'word', chunk_length_s: 30, stride_length_s: 5, streamer }));
    } finally {
      if (unload) { const a = asr; asr = null; asrSize = ''; await a.dispose(); }
    }
    return (out.chunks ?? []).map((c: any) => ({ text: c.text, start: c.timestamp[0], end: c.timestamp[1] ?? c.timestamp[0] + 0.3 }));
  }

  return { loadVocalModel, separate, transcribe };
}

/**
 * Transcription progress. The pipeline calls model.generate() once per 30s chunk (chunks start every 20s: 30s minus two
 * 5s overlaps), so wrapping it counts chunks exactly. Inside one chunk Whisper may take several passes, each picking up
 * where the last stopped; a streamer hears their timestamp tokens (<|12.34|>, relative to the pass start), and adding up
 * each pass's furthest timestamp says how far into the chunk it is. The bar never moves backwards.
 */
async function withProgress(asr: any, dur: number, progress: Progress, run: (streamer: object) => Promise<any>) {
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
