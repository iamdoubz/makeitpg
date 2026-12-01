import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFrames } from './remote.ts';

const enc = new TextEncoder();
/** A stream of `bytes`, cut into chunks at the given offsets (to split lines and binary mid-way). */
function stream(bytes: Uint8Array, cuts: number[]) {
  const at = [0, ...cuts, bytes.length];
  return new ReadableStream<Uint8Array>({
    start(c) { for (let i = 1; i < at.length; i++) c.enqueue(bytes.slice(at[i - 1], at[i])); c.close(); },
  });
}
const join = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

test('json result after progress, lines split across chunks', async () => {
  const body = enc.encode('{"progress":{"label":"Waiting"}}\n{"progress":{"label":"Transcribing vocals","value":0.5}}\n{"result":[{"text":"hi","start":1,"end":2}]}\n');
  const seen: unknown[] = [];
  const r = await readFrames(stream(body, [5, 40, 41]), (l, v) => seen.push([l, v]));
  assert.deepEqual(r, [{ text: 'hi', start: 1, end: 2 }]);
  assert.deepEqual(seen, [['Waiting', undefined], ['Transcribing vocals', 0.5]]);
});

test('binary result, header and payload in the same chunk and split', async () => {
  const f = new Float32Array([1, -2, 3.5, 0.25]);
  const body = join(enc.encode('{"progress":{"label":"Separating vocals","value":1}}\n{"bytes":16}\n'), new Uint8Array(f.buffer));
  for (const cuts of [[], [60], [body.length - 3]]) {
    const r = await readFrames(stream(body, cuts), () => {});
    assert.deepEqual(new Float32Array(r as ArrayBuffer), f);
  }
});

test('error and early close throw', async () => {
  await assert.rejects(readFrames(stream(enc.encode('{"error":"out of memory"}\n'), []), () => {}), /out of memory/);
  await assert.rejects(readFrames(stream(enc.encode('{"bytes":8}\n1234'), []), () => {}), /closed/);
});
