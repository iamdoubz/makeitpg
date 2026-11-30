import '@fontsource/poppins/latin-400.css';
import '@fontsource/poppins/latin-500.css';
import '@fontsource/poppins/latin-600.css';
import '@fontsource/righteous/latin-400.css';
import './style.css';
import WaveSurfer from 'wavesurfer.js';
import RegionsPlugin, { type Region } from 'wavesurfer.js/dist/plugins/regions.esm.js';
import { parseBlob } from 'music-metadata';
import { DEFAULT_WORDS, matcher, parseLyrics, detect, countBad, repeatSources, type Word } from './detect.ts';
import { censor, wav, type Style } from './audio.ts';
import { findLyrics } from './lyrics.ts';
import { serverDevice, remote } from './remote.ts';

const $ = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;
const ui = $<HTMLFormElement>('ui');
ui.onsubmit = e => e.preventDefault(); // not an inline handler: CSP blocks those
// Works for inputs, selects, textareas and radio groups (RadioNodeList) alike.
const field = (name: string) => ui.elements.namedItem(name) as HTMLInputElement | RadioNodeList;
const icon = (id: string) => `<svg class="i" aria-hidden="true"><use href="#i-${id}"/></svg>`;
const SR = 44100;

// ---------- settings (localStorage) ----------
const defaults: Record<string, string> = { model: 'small', dumb: '', words: DEFAULT_WORDS, style: 'dropout', format: 'mp3', bitrate: '320' };
for (const [k, def] of Object.entries(defaults)) field(k).value = localStorage.getItem(`mipg.${k}`) ?? def;
ui.addEventListener('change', e => {
  const name = (e.target as HTMLInputElement).name;
  if (name in defaults) localStorage.setItem(`mipg.${name}`, field(name).value);
});
$('resetWords').onclick = () => { field('words').value = DEFAULT_WORDS; localStorage.removeItem('mipg.words'); };
const fill = $('fill');
fill.checked = localStorage.getItem('mipg.fill') === '1'; // off by default
fill.onchange = () => localStorage.setItem('mipg.fill', fill.checked ? '1' : '0');
const syncFill = () => { fill.disabled = field('style').value !== 'dropout'; };
ui.addEventListener('change', syncFill);
syncFill();
if (!(navigator as any).gpu) {
  $('warn').hidden = false;
  $('warn').querySelector('span')!.textContent = 'Your browser has no WebGPU, so processing will be slow. Desktop Chrome or Edge is recommended.';
}

// ---------- processing server (optional, only when this page is served by server/index.ts) ----------
const server = serverDevice();
const useServer = $('useServer');
useServer.checked = localStorage.getItem('mipg.server') !== '0'; // on by default
useServer.onchange = () => localStorage.setItem('mipg.server', useServer.checked ? '1' : '0');
server.then(device => {
  if (!device) return;
  $('serverRow').hidden = false;
  $('serverInfo').textContent = `Separates and transcribes vocals on this server (${device}) instead of in your browser.`;
  if (useServer.checked) $('warn').hidden = true; // the no-WebGPU warning doesn't apply
});
/** Runs on the server when there is one and it's switched on. If the server fails, falls back to the browser. */
async function heavy<T>(onServer: () => Promise<T>, inBrowser: () => Promise<T>) {
  if (useServer.checked && await server) {
    try { return await onServer(); }
    catch (e: any) { console.error('Processing server failed, using the browser instead:', e); }
  }
  return inBrowser();
}

// ---------- worker RPC ----------
const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
const pending = new Map<number, [(v: any) => void, (e: Error) => void]>();
let nextId = 0;
worker.onmessage = ({ data }) => {
  if (data.progress) return status(data.progress.label, data.progress.value);
  const [res, rej] = pending.get(data.id)!;
  pending.delete(data.id);
  data.error ? rej(new Error(data.error)) : res(data.result);
};
const call = <T>(type: string, payload: unknown) => new Promise<T>((res, rej) => {
  pending.set(++nextId, [res, rej]);
  worker.postMessage({ id: nextId, type, payload });
});

function status(text: string | null, value?: number, error = false) {
  $('status').hidden = text === null;
  $('status').classList.toggle('error', error);
  $('statusText').textContent = text ?? '';
  $('pct').textContent = value === undefined || error ? '' : `${Math.round(value * 100)}%`;
  const bar = $<HTMLProgressElement>('bar');
  value === undefined ? bar.removeAttribute('value') : (bar.value = value);
}

// ---------- theme (waveform canvas can't use CSS vars, so resolve and re-apply on scheme change) ----------
const cssVar = (n: string) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const color = (source: string, on: boolean) => cssVar(!on ? '--flag-off' : source === 'lyrics' ? '--flag-lyrics' : source === 'you' ? '--flag-you' : '--flag-ai');
const waveTheme = () => ({ waveColor: cssVar('--wave'), progressColor: cssVar('--wave-progress'), cursorColor: cssVar('--cursor') });

// ---------- state ----------
let mix: Float32Array[] = [], vocals: Float32Array[] | null = null, words: Word[] = [], baseName = 'song';
const ws = WaveSurfer.create({ container: '#wave', ...waveTheme(), height: 120, cursorWidth: 2, dragToSeek: true });
const regions = ws.registerPlugin(RegionsPlugin.create());
let stopDrag = regions.enableDragSelection({ color: color('you', true) });
const meta = new WeakMap<Region, { word: string; source: string; on: boolean }>();

matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  ws.setOptions(waveTheme());
  for (const r of regions.getRegions()) { const m = meta.get(r)!; r.setOptions({ color: color(m.source, m.on) }); }
  stopDrag();
  stopDrag = regions.enableDragSelection({ color: color('you', true) });
});

$('play').onclick = () => ws.playPause();
const playLabel = (playing: boolean) => { $('play').innerHTML = `${icon(playing ? 'pause' : 'play')} <span>${playing ? 'Pause' : 'Play'}</span>`; };
ws.on('play', () => playLabel(true));
ws.on('pause', () => playLabel(false));

// ---------- upload ----------
$('file').onchange = () => { const f = $('file').files?.[0]; if (f) load(f); };
const drop = $('drop');
drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer?.files[0]; if (f) load(f); };

async function load(file: File) {
  $('review').hidden = $('export').hidden = true;
  $('song').hidden = false;
  $<HTMLAudioElement>('player').hidden = true;
  $('fileName').textContent = file.name;
  baseName = file.name.replace(/\.[^.]+$/, '');
  try {
    status('Decoding audio');
    const buf = await new AudioContext({ sampleRate: SR }).decodeAudioData(await file.arrayBuffer());
    mix = [buf.getChannelData(0), buf.getChannelData(buf.numberOfChannels > 1 ? 1 : 0)].map(c => c.slice());

    const tags = await parseBlob(file).then(m => m.common).catch(() => ({} as { artist?: string; title?: string }));
    const [fa, ft] = baseName.includes(' - ') ? baseName.split(' - ', 2) : ['', baseName];
    field('artist').value = tags.artist ?? fa.trim();
    field('title').value = tags.title ?? ft.trim();
    const lyricsDone = lookup(); // network lookup runs while the models work

    const stems = await heavy(
      () => remote('separate', mix as BlobPart[], '', status).then(b => {
        const f = new Float32Array(b as ArrayBuffer), n = f.length / 2;
        return [f.subarray(0, n), f.subarray(n)];
      }),
      () => call<Float32Array[]>('separate', { left: mix[0], right: mix[1] }));
    vocals = stems;
    status('Preparing vocals for transcription');
    const audio = await to16kMono(stems), size = field('model').value;
    words = await heavy(
      () => remote('transcribe', [audio as BlobPart], `size=${size}`, status) as Promise<Word[]>,
      () => call<Word[]>('transcribe', { audio, size }));
    await lyricsDone;

    status('Loading waveform');
    $('review').hidden = $('export').hidden = false; // visible first, or the waveform renders at width 0
    await ws.loadBlob(file);
    redetect();
    status(null);
  } catch (e: any) {
    console.error(e);
    status(`Something went wrong: ${e.message}`, undefined, true);
  }
}

async function to16kMono(chs: Float32Array[]) {
  const src = new AudioBuffer({ numberOfChannels: 2, length: chs[0].length, sampleRate: SR });
  chs.forEach((c, i) => src.copyToChannel(c as Float32Array<ArrayBuffer>, i));
  const ctx = new OfflineAudioContext(1, Math.ceil(src.duration * 16000), 16000);
  const node = new AudioBufferSourceNode(ctx, { buffer: src });
  node.connect(ctx.destination);
  node.start();
  return (await ctx.startRendering()).getChannelData(0);
}

// ---------- lyrics ----------
$('lookup').onclick = () => lookup();
async function lookup() {
  $('lyricsSrc').textContent = 'searching…';
  const l = await findLyrics(field('artist').value.trim(), field('title').value.trim(), mix[0].length / SR, field('dumb').value.trim());
  field('lyrics').value = l?.text ?? '';
  $('lyricsSrc').textContent = l ? l.source : 'not found, paste below';
  if (!l) $<HTMLDetailsElement>('lyricsBox').open = true;
}

// ---------- review ----------
$('redetect').onclick = () => redetect();
function redetect() {
  const isBad = matcher(field('words').value);
  const lines = parseLyrics(field('lyrics').value);
  regions.clearRegions();
  for (const f of detect(words, lines, isBad, ws.getDuration())) {
    const r = regions.addRegion({ start: f.start, end: Math.max(f.end, f.start + 0.1), color: color(f.source, true) });
    meta.set(r, { word: f.word, source: f.source, on: true });
  }
  const n = countBad(lines, isBad);
  $('stats').textContent = lines.length ? `Lyrics contain ${n} bad word${n === 1 ? '' : 's'}.` : 'No lyrics, so detection is transcript-only.';
  renderList();
}

regions.on('region-created', r => { if (!meta.has(r)) meta.set(r, { word: '(manual)', source: 'you', on: true }); renderList(); });
regions.on('region-updated', renderList);
regions.on('region-removed', renderList);

const SOURCE: Record<string, string> = { whisper: 'AI', lyrics: 'Lyrics', you: 'You' };
function renderList() {
  const list = regions.getRegions().sort((a, b) => a.start - b.start);
  $('empty').hidden = list.length > 0;
  $('flags').replaceChildren(...list.map(r => {
    const m = meta.get(r)!, tr = document.createElement('tr');
    tr.className = m.on ? '' : 'off';
    tr.innerHTML = `<td><input type="checkbox" ${m.on ? 'checked' : ''}></td><td class="word"></td>
      <td class="time">${fmt(r.start)} – ${fmt(r.end)}</td><td><span class="src ${m.source}">${SOURCE[m.source]}</span></td>
      <td class="actions"><button type="button" class="btn ghost" data-a="play">${icon('headphones')} Listen</button>
      <button type="button" class="btn ghost icon" data-a="del">${icon('x')}</button></td>`;
    tr.querySelector('.word')!.textContent = m.word;
    const box = tr.querySelector('input')!;
    box.setAttribute('aria-label', `Censor "${m.word}" at ${fmt(r.start)}`);
    box.onchange = () => { m.on = box.checked; tr.className = m.on ? '' : 'off'; r.setOptions({ color: color(m.source, m.on) }); };
    tr.querySelector<HTMLButtonElement>('[data-a=play]')!.onclick = () => { ws.setTime(Math.max(0, r.start - 1)); ws.play(r.end + 0.5); };
    const del = tr.querySelector<HTMLButtonElement>('[data-a=del]')!;
    del.setAttribute('aria-label', `Remove "${m.word}" at ${fmt(r.start)}`);
    del.onclick = () => r.remove();
    return tr;
  }));
}
const fmt = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;

// ---------- export ----------
function render() {
  const spans = regions.getRegions().filter(r => meta.get(r)?.on).map(r => ({ start: r.start, end: r.end }));
  const style = field('style').value as Style;
  return censor(mix, vocals, style === 'repeat' ? repeatSources(words, spans) : spans, style, SR, { fill: fill.checked });
}
$('preview').onclick = () => {
  const p = $<HTMLAudioElement>('player');
  if (p.src) URL.revokeObjectURL(p.src);
  p.src = URL.createObjectURL(wav(render(), SR));
  p.hidden = false;
  p.play();
};
$('download').onclick = async () => {
  const btn = $<HTMLButtonElement>('download'), fmtSel = field('format').value;
  btn.disabled = true;
  try {
    const chs = render();
    const blob = fmtSel === 'wav' ? wav(chs, SR) : await call<Blob>('mp3', { chs, sr: SR, kbps: +field('bitrate').value });
    status(null);
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `${baseName} (Clean).${fmtSel}` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  } catch (e: any) {
    status(`Export failed: ${e.message}`, undefined, true);
  } finally { btn.disabled = false; }
};
