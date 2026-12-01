// The optional LAN processing server (server/index.ts). It serves the app itself, so it's always same-origin.
import type { Progress } from './engine.ts';

/** The server's device ('cuda', 'cpu', ...), or null without one: the static site answers /api/health with 404 or index.html. */
export async function serverDevice(): Promise<string | null> {
  try {
    const res = await fetch('/api/health');
    return res.ok ? ((await res.json()).device ?? null) : null;
  } catch { return null; }
}

export async function remote(type: 'separate' | 'transcribe', body: BlobPart[], query: string, onProgress: Progress) {
  onProgress('Uploading to server');
  const res = await fetch(`/api/${type}?${query}`, { method: 'POST', body: new Blob(body) });
  if (!res.ok || !res.body) throw new Error(`server said ${res.status} ${await res.text()}`);
  return readFrames(res.body, onProgress);
}

/**
 * The server's reply is JSON lines: {progress}, then {result} or {error}. A {bytes: n} line instead means the result is
 * the n raw bytes that follow it.
 */
export async function readFrames(stream: ReadableStream<Uint8Array>, onProgress: Progress): Promise<unknown> {
  const reader = stream.getReader(), text = new TextDecoder();
  let pending = new Uint8Array(0), out: Uint8Array | null = null, got = 0;
  for (;;) {
    if (out && got === out.length) return out.buffer;
    const nl = out ? -1 : pending.indexOf(10);
    if (nl >= 0) {
      const msg = JSON.parse(text.decode(pending.subarray(0, nl)));
      pending = pending.subarray(nl + 1);
      if (msg.error) throw new Error(msg.error);
      if ('result' in msg) return msg.result;
      if (msg.progress) onProgress(msg.progress.label, msg.progress.value);
      if (msg.bytes !== undefined) {
        out = new Uint8Array(msg.bytes);
        got = Math.min(pending.length, out.length);
        out.set(pending.subarray(0, got));
      }
      continue;
    }
    const { done, value } = await reader.read();
    if (done) throw new Error('server closed the connection early');
    if (out) {
      const n = Math.min(value.length, out.length - got);
      out.set(value.subarray(0, n), got);
      got += n;
      onProgress('Downloading vocals', got / out.length);
    } else {
      const p = new Uint8Array(pending.length + value.length);
      p.set(pending); p.set(value, pending.length);
      pending = p;
    }
  }
}
