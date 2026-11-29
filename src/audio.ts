export type Style = 'dropout' | 'mute' | 'bleep' | 'reverse';
export type Span = { start: number; end: number };

/** Returns censored copies of `mix`. `vocals` = separated vocal stem (same shape), or null. */
export function censor(mix: Float32Array[], vocals: Float32Array[] | null, spans: Span[], style: Style, sr: number): Float32Array[] {
  const out = mix.map(c => c.slice());
  const len = out[0].length, fade = Math.round(0.01 * sr);
  for (const { start, end } of spans) {
    const s = Math.max(0, Math.floor(start * sr)), e = Math.min(len, Math.ceil(end * sr));
    if (e <= s) continue;
    const a = Math.max(0, s - fade), b = Math.min(len, e + fade);
    out.forEach((o, ch) => {
      const m = mix[ch], v = vocals?.[ch];
      for (let i = a; i < b; i++) {
        const g = i < s ? (i - a) / (s - a) : i >= e ? (b - i) / (b - e) : 1;
        const j = Math.min(len - 1, Math.max(0, s + e - 1 - i)); // mirror index for reverse
        const rep =
          style === 'mute' ? 0 :
          style === 'bleep' ? 0.25 * Math.sin((2 * Math.PI * 1000 * i) / sr) :
          style === 'dropout' ? (v ? m[i] - v[i] : 0) :
          v ? m[i] - v[i] + v[j] : m[j];
        o[i] = o[i] * (1 - g) + rep * g;
      }
    });
  }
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
