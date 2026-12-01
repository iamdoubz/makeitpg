// Optional LAN processing server: serves the built app (dist/) and runs vocal separation and transcription on this
// machine's GPU. Review, censoring and export stay in the browser. No auth: keep it on the LAN.
// Build with `npm run build && npm run build:server`, run with `npm run server`. See README.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ort from 'onnxruntime-node';
import { env } from '@huggingface/transformers';
import { engine, type Progress } from '../src/engine.ts';

const PORT = +(process.env.PORT ?? 8080), HOST = process.env.HOST ?? '0.0.0.0';
const DIST = fileURLToPath(new URL('../../dist/', import.meta.url)); // this file runs from server/dist/
const CACHE = process.env.CACHE_DIRECTORY ?? join(homedir(), '.cache', 'makeitpg'); // systemd's CacheDirectory= sets it
const SIZES = ['tiny', 'base', 'small', 'medium']; // the Speech model options in index.html
const MAX_BYTES = 512 * 2 ** 20; // ~25 min of stereo 44.1kHz float32
const HEADERS = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.wasm': 'application/wasm', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain',
};

env.cacheDir = join(CACHE, 'transformers');

async function fetchModel(url: string, label: string): Promise<ArrayBuffer> {
  const file = join(CACHE, basename(new URL(url).pathname));
  const hit = await readFile(file).catch(() => null);
  if (hit) return hit.buffer.slice(hit.byteOffset, hit.byteOffset + hit.length) as ArrayBuffer;
  console.log(`${label}: ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed: ${res.status} ${url}`);
  const buf = await res.arrayBuffer();
  await mkdir(CACHE, { recursive: true });
  await writeFile(file + '.part', new Uint8Array(buf));
  await rename(file + '.part', file); // never leave a half-written model behind
  return buf;
}

// Progress goes to whichever request is running. Only one runs at a time (see `queue`).
let sink: Progress | null = null;
const makeEngine = (device: string) => engine({
  ort,
  providers: [device],
  fetchModel,
  progress: (label, value) => sink?.(label, value),
  unload: device !== 'cpu', // GPU memory: see EngineOptions.unload
  asr: async () => ({ device, dtype: device === 'cpu' ? 'q8' : { encoder_model: 'fp16', decoder_model_merged: 'q4' } }),
});

// dml (DirectML, Windows) is opt-in only: it fails to load the vocal model ("The parameter is incorrect").
const auto = process.platform === 'linux' && process.arch === 'x64' ? 'cuda' : 'cpu';
const wanted = process.env.MAKEITPG_DEVICE ?? auto;
if (!['cuda', 'dml', 'cpu'].includes(wanted)) throw new Error(`MAKEITPG_DEVICE must be cuda, dml or cpu, not "${wanted}"`);

/** Loads the vocal model on the wanted device up front, so a broken GPU setup shows at startup and falls back to CPU. */
const ready = (async () => {
  let device = wanted, eng = makeEngine(device);
  try {
    await eng.loadVocalModel();
  } catch (e: any) {
    if (device === 'cpu') throw e;
    console.error(`Could not use ${device}, falling back to CPU (slow). Reason: ${e.message}`);
    device = 'cpu'; eng = makeEngine(device);
    await eng.loadVocalModel();
  }
  console.log(`Ready on ${device}`);
  return { device, eng };
})();
ready.catch(e => { console.error(e); process.exit(1); });

/** The request body as float32 samples. Needs Content-Length (fetch sets it for a Blob body). */
async function readSamples(req: IncomingMessage, multiple: number) {
  const len = Number(req.headers['content-length']);
  if (!(len > 0 && len <= MAX_BYTES && len % multiple === 0)) throw new HttpError(400, 'bad or missing Content-Length');
  const buf = new Uint8Array(len);
  let got = 0;
  for await (const chunk of req as AsyncIterable<Uint8Array>) {
    if (got + chunk.length > len) throw new HttpError(400, 'body longer than Content-Length');
    buf.set(chunk, got);
    got += chunk.length;
  }
  if (got !== len) throw new HttpError(400, 'body shorter than Content-Length');
  return new Float32Array(buf.buffer);
}

// ponytail: one job at a time, since there's one GPU and two songs at once would run it out of memory.
let queue: Promise<unknown> = Promise.resolve();

/** POST /api/separate (body: left then right channel) and /api/transcribe?size= (body: 16kHz mono). Reply: see readFrames in src/remote.ts. */
async function job(req: IncomingMessage, res: ServerResponse, type: string, url: URL) {
  const size = url.searchParams.get('size') ?? '';
  if (type === 'transcribe' && !SIZES.includes(size)) throw new HttpError(400, 'unknown size');
  const samples = await readSamples(req, type === 'separate' ? 8 : 4);

  res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
  const send = (msg: object) => res.write(JSON.stringify(msg) + '\n');
  send({ progress: { label: 'Waiting for the server' } });
  const run = queue.then(async () => {
    const started = Date.now();
    sink = (label, value) => send({ progress: { label, value } });
    try {
      const { eng } = await ready;
      if (type === 'separate') {
        const n = samples.length / 2;
        const [l, r] = await eng.separate({ left: samples.subarray(0, n), right: samples.subarray(n) });
        send({ bytes: l.byteLength + r.byteLength });
        for (const c of [l, r]) res.write(new Uint8Array(c.buffer, c.byteOffset, c.byteLength));
      } else {
        send({ result: await eng.transcribe({ audio: samples, size }) });
      }
      console.log(`${type}: ${(samples.length / (type === 'separate' ? 2 * 44100 : 16000)).toFixed(0)}s of audio in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    } catch (e: any) {
      console.error(e);
      send({ error: e?.message ?? String(e) });
    } finally {
      sink = null;
      res.end();
    }
  });
  queue = run.catch(() => {});
  await run;
}

async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string) {
  let file = join(DIST, decodeURIComponent(pathname));
  if (!file.startsWith(DIST)) throw new HttpError(404, 'not found'); // DIST ends with a separator
  if ((await stat(file).catch(() => null))?.isDirectory()) file = join(file, 'index.html');
  if (!(await stat(file).catch(() => null))?.isFile()) throw new HttpError(404, 'not found');
  // Send the build's precompressed copy when there is one.
  const accepts = String(req.headers['accept-encoding'] ?? '');
  let encoding = '', ext = '';
  for (const [e, x] of [['br', '.br'], ['gzip', '.gz']]) {
    if (accepts.includes(e) && (await stat(file + x).catch(() => null))?.isFile()) { encoding = e; ext = x; break; }
  }
  res.writeHead(200, {
    ...HEADERS,
    'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
    ...(encoding && { 'Content-Encoding': encoding, Vary: 'Accept-Encoding' }),
  });
  if (req.method === 'HEAD') return void res.end();
  createReadStream(file + ext).pipe(res);
}

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const api = /^\/api\/(health|separate|transcribe)$/.exec(url.pathname)?.[1];
    if (api === 'health') {
      const { device } = await ready;
      res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify({ device }));
    } else if (api && req.method === 'POST') await job(req, res, api, url);
    else if (req.method === 'GET' || req.method === 'HEAD') await serveStatic(req, res, url.pathname);
    else throw new HttpError(405, 'method not allowed');
  } catch (e: any) {
    if (!(e instanceof HttpError)) console.error(e);
    if (!res.headersSent) res.writeHead(e instanceof HttpError ? e.status : 500, { ...HEADERS, 'Content-Type': 'text/plain' });
    res.end(e instanceof HttpError ? e.message : 'internal error');
  }
}).listen(PORT, HOST, () => console.log(`Make it PG server on http://${HOST}:${PORT} (loading models on ${wanted}...)`));
