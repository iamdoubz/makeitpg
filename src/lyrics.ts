// Only artist/title/duration leave the browser here. Never the audio.
export type Lyrics = { text: string; source: string } | null;

async function lrclib(artist: string, title: string, duration: number): Promise<Lyrics> {
  const q = new URLSearchParams({ artist_name: artist, track_name: title });
  let r = await fetch(`https://lrclib.net/api/get?${q}&duration=${Math.round(duration)}`);
  let hit = r.ok ? await r.json() : null;
  if (!hit) {
    r = await fetch(`https://lrclib.net/api/search?${q}`);
    // Search is fuzzy: only accept a result whose title matches and length is close.
    const n = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    hit = r.ok ? (await r.json()).find((h: any) => n(h.trackName).includes(n(title)) && Math.abs(h.duration - duration) < 15) : null;
  }
  if (!hit) return null;
  if (hit.instrumental) return { text: '', source: 'lrclib (instrumental)' };
  const text = hit.syncedLyrics || hit.plainLyrics;
  return text ? { text, source: hit.syncedLyrics ? 'lrclib (synced)' : 'lrclib' } : null;
}

// dumb (Genius frontend) has no CORS: the instance must be same-origin (reverse proxy) or add the header itself.
async function dumb(base: string, artist: string, title: string): Promise<Lyrics> {
  base = base.replace(/\/+$/, '');
  const html = async (u: string) => new DOMParser().parseFromString(await (await fetch(u)).text(), 'text/html');
  const search = await html(`${base}/search?q=${encodeURIComponent(`${artist} ${title}`)}`);
  const href = [...search.querySelectorAll('a[href]')].map(a => a.getAttribute('href')!).find(h => /-lyrics$/.test(h));
  if (!href) return null;
  const el = (await html(base + href)).querySelector('#lyrics');
  if (!el) return null;
  el.querySelectorAll('br').forEach(b => b.replaceWith('\n'));
  const text = el.textContent!.trim();
  return text ? { text, source: 'dumb' } : null;
}

export async function findLyrics(artist: string, title: string, duration: number, dumbUrl: string): Promise<Lyrics> {
  if (!artist || !title) return null;
  const tries: (() => Promise<Lyrics>)[] = [() => lrclib(artist, title, duration)];
  if (dumbUrl) tries.push(() => dumb(dumbUrl, artist, title));
  for (const t of tries) {
    try { const l = await t(); if (l) return l; } catch (e) { console.warn('lyrics source failed', e); }
  }
  return null;
}
