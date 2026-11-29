export type Style = 'dropout' | 'mute' | 'bleep' | 'reverse';
export type Span = { start: number; end: number };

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
  const win = spans.map(({ start, end }) => {
    const s = Math.max(0, Math.floor(start * sr)), e = Math.min(len, Math.ceil(end * sr));
    return { s, e, a: Math.max(0, s - fade), b: Math.min(len, e + fade) };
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
  win.forEach(({ s, e, a, b }, k) => out.forEach((o, ch) => {
    const m = mix[ch], v = vocals?.[ch], f = fills?.[k];
    for (let i = a; i < b; i++) {
      const g = i < s ? (i - a) / (s - a) : i >= e ? (b - i) / (b - e) : 1;
      const j = Math.min(len - 1, Math.max(0, s + e - 1 - i)); // mirror index for reverse
      const rep =
        style === 'mute' ? 0 :
        style === 'bleep' ? 0.25 * Math.sin((2 * Math.PI * 1000 * i) / sr) :
        style === 'dropout' ? (v ? m[i] - v[i] + (f ? (f.g - 1) * f.hp[ch][i - a] : 0) : 0) :
        v ? m[i] - v[i] + v[j] : m[j];
      o[i] = o[i] * (1 - g) + rep * h * g;
    }
  }));
  return out;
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
