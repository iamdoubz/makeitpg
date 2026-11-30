import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_WORDS, matcher, parseLyrics, detect, countBad, repeatSources } from './detect.ts';
import { censor, stretch, wav } from './audio.ts';

test('matcher', () => {
  const bad = matcher(DEFAULT_WORDS);
  for (const w of [' Fucking', 'motherfucker,', 'bullshit', 'sh*t', 'f**k', 'ASS!', "bitchin'",
    'shit', 'piss', 'pissed', 'fuck', 'cunt', 'cocksucker', 'motherfucker', 'tits', 'tit', 'fart', 'turd', 'twat', 'damn', 'hell', 'badass'])
    assert.ok(bad(w), w);
  for (const w of ['assume', 'class', 'hello', 'cockpit', '', 'pass', 'title', 'titan', 'farther', 'arsenal', 'shell', 'cumulus', 'pickup', 'grass'])
    assert.ok(!bad(w), w);
});

test('parseLyrics handles LRC, multi-stamps and plain', () => {
  const l = parseLyrics('[00:10.00]hello world\n[00:05.50][00:20.00]chorus\nplain line');
  assert.deepEqual(l.map(x => x.time), [5.5, 10, 20, null]);
  assert.equal(countBad(parseLyrics('oh shit\nfuck this shit'), matcher(DEFAULT_WORDS)), 3);
});

test('detect: whisper hits + lyric suggestions without duplicates', () => {
  const bad = matcher(DEFAULT_WORDS);
  const words = [
    { text: ' what', start: 10, end: 10.3 }, { text: ' the', start: 10.3, end: 10.5 }, { text: ' fudge', start: 10.5, end: 11 },
    { text: ' shit', start: 12, end: 12.4 },
  ];
  const lines = parseLyrics('[00:10.00]what the fuck\n[00:12.00]shit man\n[00:14.00]clean');
  const flags = detect(words, lines, bad, 20);
  assert.equal(flags.length, 2);
  assert.deepEqual(flags[0], { start: 10.5, end: 11, word: 'fuck', source: 'lyrics' }); // snapped to misheard word
  assert.equal(flags[1].source, 'whisper');
});

test('censor styles', () => {
  const sr = 1000, mix = [new Float32Array(1000).fill(0.5)], voc = [new Float32Array(1000).fill(0.2)];
  const span = [{ start: 0.4, end: 0.6 }];
  assert.equal(censor(mix, null, span, 'mute', sr)[0][500], 0);
  assert.ok(Math.abs(censor(mix, voc, span, 'dropout', sr)[0][500] - 0.3) < 1e-6);
  assert.equal(censor(mix, voc, span, 'dropout', sr)[0][100], 0.5); // untouched outside
  assert.equal(mix[0][500], 0.5); // input not mutated
  assert.equal(wav(mix, sr).size, 44 + 2000);
});

test('repeat: earlier clean word, snapped to real word edges and stretched over the bad word', () => {
  const w = (text: string, start: number, end: number) => ({ text, start, end });
  const words = [w(' at', 1, 1.2), w(' your', 1.2, 1.4), w(' fucking', 1.4, 1.8), w(' bitch', 1.8, 2.2), w(' later', 5, 5.3)];
  const spans = [{ start: 1.4, end: 1.8 }, { start: 1.8, end: 2.2 }, { start: 5, end: 5.3 }, { start: 0.5, end: 0.8 }];
  assert.deepEqual(repeatSources(words, spans).map(s => s.src), [
    { start: 1.2, end: 1.4 }, { start: 1.2, end: 1.4 }, // both get "your", never "fucking"
    undefined, // "bitch" is censored and "your" is > 2s back
    undefined, // nothing before
  ]);


  // "your" = 300 Hz tone 1.00-1.20s, gap, "bitch" = 500 Hz 1.25-1.65s. Whisper's times are deliberately off.
  const sr = 8000, n = 2 * sr, inst = 0.1, tone = (f: number, a: number, b: number) => (t: number) => t >= a && t < b ? 0.3 * Math.sin(2 * Math.PI * f * t) : 0;
  const your = tone(300, 1, 1.2), bitch = tone(500, 1.25, 1.65);
  const voc = [Float32Array.from({ length: n }, (_, i) => your(i / sr) + bitch(i / sr))], mix = [voc[0].map(x => x + inst)];
  const out = censor(mix, voc, [{ start: 1.3, end: 1.6, src: { start: 1.08, end: 1.3 } }], 'repeat', sr)[0];
  const amp = (f: number, a: number, b: number) => { // strength of frequency f in out - inst over [a, b)
    let re = 0, im = 0;
    for (let i = a * sr; i < b * sr; i++) { re += (out[i] - inst) * Math.cos(2 * Math.PI * f * i / sr); im += (out[i] - inst) * Math.sin(2 * Math.PI * f * i / sr); }
    return 2 * Math.hypot(re, im) / ((b - a) * sr);
  };
  assert.ok(amp(500, 1.3, 1.6) < 0.01, 'bad word gone');
  assert.ok(amp(300, 1.3, 1.6) > 0.2, 'repeated word sung over it, same pitch');
  assert.ok(amp(300, 1.62, 1.64) > 0.1, "stretched to the bad word's real end, not Whisper's");
  assert.equal(out[0.5 * sr], mix[0][0.5 * sr]); // untouched outside
  assert.ok(Math.abs(out[1.1 * sr] - mix[0][1.1 * sr]) < 1e-6, 'the original word itself is untouched');
});

test('stretch: right length, pitch unchanged', () => {
  const sr = 8000, x = [Float32Array.from({ length: 0.2 * sr }, (_, i) => Math.sin(2 * Math.PI * 440 * i / sr))];
  const y = stretch(x, 0.37 * sr, sr)[0];
  assert.equal(y.length, 0.37 * sr);
  let zc = 0;
  for (let i = 0.05 * sr; i < 0.32 * sr; i++) if (y[i - 1] < 0 !== y[i] < 0) zc++;
  assert.ok(Math.abs(zc / 0.27 / 2 - 440) < 15, `${zc / 0.27 / 2} Hz`);
});

test('dropout fill: louder gap than plain dropout, never clips past the original peak', () => {
  const sr = 44100, n = sr * 2;
  const inst = Float32Array.from({ length: n }, (_, i) => 0.4 * Math.sin(2 * Math.PI * 60 * i / sr) + 0.2 * Math.sin(2 * Math.PI * 800 * i / sr));
  const voc = Float32Array.from({ length: n }, (_, i) => 0.3 * Math.sin(2 * Math.PI * 1500 * i / sr));
  const mix = [Float32Array.from(inst, (x, i) => x + voc[i])], span = [{ start: 0.9, end: 1.1 }];
  const rms = (x: Float32Array) => Math.sqrt(x.subarray(sr, sr + 4000).reduce((a, v) => a + v * v, 0) / 4000);
  const plain = censor(mix, [voc], span, 'dropout', sr)[0], filled = censor(mix, [voc], span, 'dropout', sr, { fill: true })[0];
  const peak = (x: Float32Array) => x.reduce((a, v) => Math.max(a, Math.abs(v)), 0);
  assert.ok(rms(filled) / peak(filled) > (rms(plain) / peak(plain)) * 1.1, 'gap is fuller relative to the song');
  assert.ok(peak(filled) <= peak(mix[0]) + 1e-6, 'no new peaks');
  assert.equal(censor(mix, [voc], span, 'mute', sr, { fill: true })[0][sr], 0); // fill only affects dropout
});
