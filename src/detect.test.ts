import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_WORDS, matcher, parseLyrics, detect, countBad } from './detect.ts';
import { censor, wav } from './audio.ts';

test('matcher', () => {
  const bad = matcher(DEFAULT_WORDS);
  for (const w of [' Fucking', 'motherfucker,', 'bullshit', 'sh*t', 'f**k', 'ASS!', "bitchin'"]) assert.ok(bad(w), w);
  for (const w of ['assume', 'class', 'hello', 'cockpit', '', 'pass']) assert.ok(!bad(w), w);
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
