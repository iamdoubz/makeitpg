import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_WORDS, matcher, parseLyrics, detect, countBad } from './detect.ts';
import { censor, wav } from './audio.ts';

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
