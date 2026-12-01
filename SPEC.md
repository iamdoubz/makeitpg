# Make it PG — Spec

Upload an explicit song, get a clean version. All audio processing happens in the browser; the audio file never leaves the device.

## Flow

1. **Upload** one audio file (anything the browser can decode: mp3, m4a, wav, flac, ogg).
2. **Identify**: read ID3/metadata tags (fallback: parse `Artist - Title` from filename) into editable Artist/Title fields.
3. **Lyrics lookup** (only artist/title/duration go over the network), first hit wins:
   1. [lrclib](https://lrclib.net) — synced (LRC) or plain lyrics, CORS-enabled.
   2. [dumb](https://github.com/rramiachraf/dumb) — Genius frontend. Optional, **configurable instance URL**, empty by default. dumb sends no CORS headers, so the instance must be same-origin (reverse-proxied, e.g. `/dumb/`) or add `Access-Control-Allow-Origin` itself.
   3. Manual paste.
4. **Process** (in a Web Worker):
   - Vocal separation: HTDemucs via [`demucs-web`](https://github.com/timcsy/demucs-web) (onnxruntime-web, WebGPU → WASM). ~172MB model, cached.
   - Transcription: Whisper (English-only, `onnx-community/whisper-*.en_timestamped`) via `@huggingface/transformers`, word-level timestamps, run on the isolated vocal stem.
5. **Detect**: transcript words matched against the bad-word list. Lyrics cross-check: bad words found in synced lyrics but missed by Whisper become *suggested* flags at an estimated position.
6. **Review**: waveform with one region per flag. User can toggle, drag/resize, delete, add (drag on waveform), audition, and preview the clean render.
7. **Export**: MP3 (in-browser LAME) or WAV.

## Settings (localStorage)

| Setting | Options | Default |
|---|---|---|
| Censor style | vocal dropout, mute, bleep, reverse, repeat | vocal dropout |
| Whisper model | tiny / base / small / medium (.en) | small |
| Bad-word list | editable, one per line, `*` suffix = prefix match | built-in list |
| dumb instance URL | any URL | empty |

Vocal separation always runs (dropout needs it; it also makes Whisper far more accurate on sung vocals).

## Censor styles

- **Vocal dropout**: subtract the vocal stem → instrumental keeps playing.
- **Mute**: silence the whole mix.
- **Bleep**: silence + 1kHz tone.
- **Reverse**: instrumental + reversed vocal segment.
- **Repeat**: instrumental + the vocal of the nearest earlier uncensored word (within 2s), sung over the bad word. Whisper's word edges are off by ~0.1s, so both words' edges are snapped to quiet points in the vocal stem (within ~0.2s, nearer wins), the source word's quiet ends are trimmed, and it's time-stretched (WSOLA, pitch unchanged) to the bad word's real length, starting at its real start. It follows the bad word's loudness curve (60ms RMS, only ever turned down) with 30ms fades. No usable source word: plain vocal dropout. Pitch is not matched.

All use 40ms fades so the cut isn't abrupt.

**Fill the gap** (optional, off by default, dropout only): removing the lead vocal from a loud master leaves a ~2 LU loudness hole. This boosts the instrumental above 150Hz (bass untouched) to match the original's K-weighted loudness at that spot (cap +6 dB), and lowers the whole song just enough that no boosted gap peaks above the original. Typical cost: the song plays a few dB quieter overall.

## Non-goals (for now)

- Batch processing (one song at a time).
- Non-English songs.
- Server-side processing beyond the optional LAN server below. No Genius proxy.

## Processing server (optional)

`server/index.ts`, built with `npm run build:server` (Vite SSR build, so the Whisper timing fix applies to transformers.js's Node build too). It serves `dist/` with the COOP/COEP headers, so the app is same-origin with it: no CORS, mixed-content or CSP changes. Vocal separation and transcription share `src/engine.ts` with the worker; only the ONNX Runtime (onnxruntime-node), devices and model cache differ.

- `GET /api/health` → `{ device }`. The app shows **Use processing server** in Settings only when this answers (the static site returns 404 or index.html).
- `POST /api/separate`: body is the left then right channel, float32, 44.1kHz. `POST /api/transcribe?size=`: body is 16kHz mono float32.
- Reply is JSON lines: `{progress}`… then `{result}` or `{error}`; `{bytes: n}` means the result is the n raw bytes that follow (the vocal stem, left then right).
- One job at a time. No auth: LAN only.
- Device: CUDA on Linux x64, else CPU. The vocal model is loaded at startup; if the GPU fails there, the server falls back to CPU and says why. If a request fails, the app redoes that step in the browser.

## Platform

- Vite + vanilla TypeScript, static build.
- Desktop-first (WebGPU in Chrome/Edge). Mobile allowed with a "may be slow" warning.
- Full PWA (installable, offline except lyrics lookup). Models cached in Cache Storage after first run.
- **Self-hosted.** Server must send these headers (multithreaded WASM needs `SharedArrayBuffer`):

  ```
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  ```
