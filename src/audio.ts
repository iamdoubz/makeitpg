export type Style = 'dropout' | 'mute' | 'bleep' | 'reverse' | 'repeat';
/** `src` (repeat style only): the earlier word whose vocal is sung again over this span. */
export type Span = { start: number; end: number; src?: { start: number; end: number } };

type Coefs = [number, number, number];
function biquad(x: Float32Array, [b0, b1, b2]: Coefs, [a0, a1, a2]: Coefs) {
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}
// ITU-R BS.1770 K-weighting. ponytail: coefficients are for 44.1 kHz, the only rate the app decodes to.
const kw = (x: Float32Array) => biquad(biquad(x, [1.53090959, -2.65116903, 1.16916686], [1, -1.66375011, 0.71265753]), [1, -2, 1], [1, -1.98998878, 0.99000867]);
function highpass(x: Float32Array, f: number, sr: number) {
  const w = (2 * Math.PI * f) / sr, c = Math.cos(w), al = Math.sin(w) / Math.SQRT2; // Butterworth, Q = 1/√2
  return biquad(x, [(1 + c) / 2, -(1 + c), (1 + c) / 2], [1 + al, -2 * c, 1 - al]);
}

/**
 * "Fill the gap" for vocal dropout: boost the instrumental above 150 Hz (bass untouched) so the gap is as loud
 * as the original was there. Loudness is quadratic in the boost g, so g is solved directly; capped at +6 dB.
 */
function fillGap(mix: Float32Array[], vocals: Float32Array[], s: number, e: number, a: number, b: number, sr: number) {
  const w0 = Math.max(0, a - Math.round(0.5 * sr)); // filter warm-up context
  let A = 0, B = 0, C = 0, M = 0;
  const hp = mix.map((m, ch) => {
    const v = vocals[ch], inst = Float32Array.from(m.subarray(w0, b), (x, i) => x - v[w0 + i]);
    const hi = highpass(inst, 150, sr), lo = inst.map((x, i) => x - hi[i]);
    const KM = kw(m.subarray(w0, b)), KL = kw(lo), KH = kw(hi);
    for (let i = s - w0; i < e - w0; i++) { A += KL[i] ** 2; B += KL[i] * KH[i]; C += KH[i] ** 2; M += KM[i] ** 2; }
    return hi.subarray(a - w0);
  });
  // A + 2Bg + Cg² = M
  const g = A >= M || C === 0 ? 1 : Math.min(2, Math.max(1, (-B + Math.sqrt(B * B - C * (A - M))) / C));
  return { g, hp };
}

/** Returns censored copies of `mix`. `vocals` = separated vocal stem (same shape), or null. */
export function censor(mix: Float32Array[], vocals: Float32Array[] | null, spans: Span[], style: Style, sr: number, { fill = false } = {}): Float32Array[] {
  const len = mix[0].length, fade = Math.round(0.04 * sr);
  const win = spans.map(span => {
    const s = Math.max(0, Math.floor(span.start * sr)), e = Math.min(len, Math.ceil(span.end * sr));
    return { s, e, a: Math.max(0, s - fade), b: Math.min(len, e + fade), span };
  }).filter(w => w.e > w.s);

  const fills = fill && style === 'dropout' && vocals ? win.map(w => fillGap(mix, vocals, w.s, w.e, w.a, w.b, sr)) : null;
  // Headroom: loud masters sit at full scale, so lower the whole song just enough that no boosted gap clips.
  let h = 1;
  if (fills) {
    let peak = 0, need = 0;
    for (const c of mix) for (const x of c) peak = Math.max(peak, Math.abs(x));
    win.forEach(({ a, b }, k) => mix.forEach((m, ch) => {
      const v = vocals![ch], { g, hp } = fills[k];
      for (let i = a; i < b; i++) need = Math.max(need, Math.abs(m[i] - v[i] + (g - 1) * hp[ch][i - a]));
    }));
    if (need > peak) h = peak / need;
  }

  const out = mix.map(c => h === 1 ? c.slice() : c.map(x => x * h));
  const env = style === 'repeat' && vocals ? vocalEnv(vocals, sr) : null;
  win.forEach(({ s, e, a, b, span }, k) => {
    if (env && span.src && repeatWord(out, mix, vocals!, span, span.src, env, sr)) return;
    const st = style === 'repeat' ? 'dropout' : style; // repeat without a usable source word: plain vocal dropout
    out.forEach((o, ch) => {
      const m = mix[ch], v = vocals?.[ch], f = fills?.[k];
      for (let i = a; i < b; i++) {
        const g = i < s ? (i - a) / (s - a) : i >= e ? (b - i) / (b - e) : 1;
        const j = Math.min(len - 1, Math.max(0, s + e - 1 - i)); // mirror index for reverse
        const rep =
          st === 'mute' ? 0 :
          st === 'bleep' ? 0.25 * Math.sin((2 * Math.PI * 1000 * i) / sr) :
          st === 'dropout' ? (v ? m[i] - v[i] + (f ? (f.g - 1) * f.hp[ch][i - a] : 0) : 0) :
          v ? m[i] - v[i] + v[j] : m[j]; // reverse
        o[i] = o[i] * (1 - g) + rep * h * g;
      }
    });
  });
  return out;
}

// ---------- repeat style ----------
// Whisper's word edges are off by ~0.1s either way, so a plain copy sounded like a skipping CD: it cut the first
// consonant off the repeated word and butted it straight against the original. Instead: find the real edges in the
// vocal, start the copy where the bad word really starts, stretch it to the bad word's length (pitch unchanged),
// and give it the bad word's loudness curve.

const HOP = 0.01; // vocal envelope resolution, seconds

/** 10ms RMS of the (mono) vocal. Word edges are its quiet points. */
function vocalEnv(v: Float32Array[], sr: number) {
  const hop = Math.round(HOP * sr), l = v[0], r = v[v.length - 1], e = new Float32Array(Math.floor(l.length / hop));
  for (let k = 0; k < e.length; k++) {
    let sum = 0;
    for (let i = k * hop; i < (k + 1) * hop; i++) sum += ((l[i] + r[i]) / 2) ** 2;
    e[k] = Math.sqrt(sum / hop);
  }
  return e;
}

/** Sample index of the word edge near time t: the quietest point, where 0.1s of distance costs 20% of the peak. */
export function wordEdge(env: Float32Array, t: number, sr: number, back = 0.2, fwd = 0.12) {
  const at = (k: number) => (k + 0.5) * HOP;
  const a = Math.max(0, Math.floor((t - back) / HOP)), b = Math.min(env.length, Math.ceil((t + fwd) / HOP));
  if (b <= a) return Math.round(t * sr);
  let peak = 0, best = a, score = Infinity;
  for (let k = a; k < b; k++) peak = Math.max(peak, env[k]);
  for (let k = a; k < b; k++) {
    const sc = env[k] + 2 * peak * Math.abs(at(k) - t);
    if (sc < score) { score = sc; best = k; }
  }
  return Math.round(at(best) * sr);
}

/**
 * WSOLA time-stretch to `outLen` samples, pitch unchanged: overlap-adds 40ms windows of the input, each nudged by up
 * to 10ms so its waveform lines up with the previous one.
 */
export function stretch(x: Float32Array[], outLen: number, sr: number): Float32Array[] {
  const N = Math.round(0.04 * sr), Hs = N >> 1, tol = Math.round(0.01 * sr), len = x[0].length;
  if (len < N || outLen < N) return x.map(c => { const o = new Float32Array(outLen); o.set(c.subarray(0, outLen)); return o; });
  const frames = Math.ceil((outLen - N) / Hs) + 1, Ha = (len - N) / Math.max(1, frames - 1);
  const w = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
  const mono = (p: number) => (p < 0 || p >= len ? 0 : (x[0][p] + x[x.length - 1][p]) / 2);
  const y = x.map(() => new Float32Array(outLen + N)), wsum = new Float32Array(outLen + N);
  let prev = -1;
  for (let m = 0; m < frames; m++) {
    const nom = Math.round(m * Ha);
    let pos = nom;
    if (prev >= 0) { // the window whose waveform best continues the previous one
      let best = -Infinity;
      for (let p = nom - tol; p <= nom + tol; p++) {
        let dot = 0;
        for (let i = 0; i < N; i++) dot += mono(prev + Hs + i) * mono(p + i);
        if (dot > best) { best = dot; pos = p; }
      }
    }
    for (let i = 0; i < N; i++) {
      const p = pos + i, o = m * Hs + i;
      if (p >= 0 && p < len) x.forEach((c, ch) => { y[ch][o] += c[p] * w[i]; });
      wsum[o] += w[i];
    }
    prev = pos;
  }
  return y.map(c => Float32Array.from(c.subarray(0, outLen), (v, i) => v / Math.max(wsum[i], 1e-3)));
}

/** Moving RMS over `win` samples, centered. */
function movingRms(x: Float32Array, win: number) {
  const c = new Float64Array(x.length + 1), h = win >> 1;
  for (let i = 0; i < x.length; i++) c[i + 1] = c[i] + x[i] * x[i];
  return Float32Array.from(x, (_, i) => {
    const a = Math.max(0, i - h), b = Math.min(x.length, i + h + 1);
    return Math.sqrt((c[b] - c[a]) / (b - a));
  });
}

/** Sings the source word over the bad word in `out`. False if the edges don't make sense (caller falls back). */
function repeatWord(out: Float32Array[], mix: Float32Array[], vocals: Float32Array[], span: Span, src: { start: number; end: number }, env: Float32Array, sr: number) {
  let s0 = wordEdge(env, src.start, sr), s1 = wordEdge(env, src.end, sr);
  const b0 = Math.max(s1, wordEdge(env, span.start, sr)), b1 = wordEdge(env, span.end, sr, 0.1, 0.15);
  // Trim the quiet gap off both ends of the source word, or stretching would turn it into a hole.
  const hop = Math.round(HOP * sr), lvl = (i: number) => env[Math.min(env.length - 1, Math.floor(i / hop))];
  let peak = 0;
  for (let i = s0; i < s1; i += hop) peak = Math.max(peak, lvl(i));
  while (s0 < s1 && lvl(s0) < 0.1 * peak) s0 += hop;
  while (s1 > s0 && lvl(s1 - 1) < 0.1 * peak) s1 -= hop;
  if (s1 - s0 < 0.05 * sr || b1 - b0 < 0.05 * sr) return false;
  const n = b1 - b0, rep = stretch(vocals.map(c => c.subarray(s0, s1)), n, sr);
  const mono = (cs: Float32Array[], a: number, b: number) => Float32Array.from({ length: b - a }, (_, i) => (cs[0][a + i] + cs[cs.length - 1][a + i]) / 2);
  const w = Math.round(0.06 * sr), eBad = movingRms(mono(vocals, b0, b1), w), eRep = movingRms(mono(rep, 0, n), w);
  const fade = Math.min(Math.round(0.03 * sr), n >> 1), x = Math.round(0.01 * sr);
  out.forEach((o, ch) => {
    const m = mix[ch], v = vocals[ch];
    for (let i = Math.max(0, b0 - x); i < Math.min(o.length, b1 + x); i++) {
      const t = i - b0;
      const cut = t < 0 ? 1 + t / x : t >= n ? 1 - (t - n + 1) / x : 1; // original vocal out, 10ms ramps outside
      // Follows the bad word's loudness, only ever turned down: loud masters have no headroom.
      const gain = Math.min(1, Math.max(0.25, eBad[t] / Math.max(eRep[t], 1e-4)));
      const r = t >= 0 && t < n ? rep[ch][t] * gain * Math.min(1, t / fade, (n - 1 - t) / fade) : 0;
      o[i] = m[i] - v[i] * cut + r;
    }
  });
  return true;
}

export function wav(chs: Float32Array[], sr: number): Blob {
  const n = chs[0].length, c = chs.length, buf = new DataView(new ArrayBuffer(44 + n * c * 2));
  const str = (o: number, s: string) => [...s].forEach((ch, i) => buf.setUint8(o + i, ch.charCodeAt(0)));
  str(0, 'RIFF'); buf.setUint32(4, 36 + n * c * 2, true); str(8, 'WAVEfmt ');
  buf.setUint32(16, 16, true); buf.setUint16(20, 1, true); buf.setUint16(22, c, true);
  buf.setUint32(24, sr, true); buf.setUint32(28, sr * c * 2, true); buf.setUint16(32, c * 2, true); buf.setUint16(34, 16, true);
  str(36, 'data'); buf.setUint32(40, n * c * 2, true);
  for (let i = 0, o = 44; i < n; i++) for (let k = 0; k < c; k++, o += 2) buf.setInt16(o, Math.max(-1, Math.min(1, chs[k][i])) * 0x7fff, true);
  return new Blob([buf], { type: 'audio/wav' });
}

export const toInt16 = (f: Float32Array) => Int16Array.from(f, x => Math.max(-1, Math.min(1, x)) * 0x7fff);
