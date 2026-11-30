export type Word = { text: string; start: number; end: number };
export type Flag = { start: number; end: number; word: string; source: 'whisper' | 'lyrics' };
export type LyricLine = { time: number | null; text: string };

// `*` = any letters. Exact matches unless wildcarded, so "ass" doesn't hit "assume".
// Kid-friendly baseline: Carlin's seven words + his later additions (fart, turd, twat), mild swears a kids' radio
// edit removes (damn, hell, crap), sexual terms, and slurs. Words with innocent prefixes ("tit" -> "title",
// "fart" -> "farther", "arse" -> "arsenal") are listed form by form instead of wildcarded.
export const DEFAULT_WORDS = `*fuck*
*shit*
piss*
cunt*
cock
cocks
cocksucker*
tit
tits
titty
titties
boob
boobs
boobies
fart
farts
farted
farting
turd
turds
twat*
bitch*
bastard*
damn*
dammit
goddamn*
hell
crap
crappy
ass
asses
arse
arses
asshole*
arsehole*
asshat*
asswipe*
badass*
dumbass*
fatass*
jackass*
kickass*
smartass*
dick
dicks
dickhead*
prick
pricks
douche*
pussy
pussies
dildo*
cum
jizz*
blowjob*
handjob*
porn*
horny
boner*
whore*
slut*
skank*
thot
thots
hoe
hoes
wank*
bollocks
nigga*
nigger*
fag
fags
faggot*
dyke
dykes
retard
retards
retarded
tranny
trannies
spic
spics
chink
chinks
kike
kikes
gook
gooks
wetback*`;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9*]/g, '');
const esc = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

export function matcher(list: string) {
  const parts = list.split(/\r?\n/).map(l => norm(l.trim())).filter(Boolean);
  if (!parts.length) return () => false;
  const re = new RegExp('^(?:' + parts.map(p => p.split('*').map(esc).join('[a-z0-9]*')).join('|') + ')$');
  return (word: string) => {
    const n = norm(word);
    // Whisper sometimes self-censors ("f**k", "sh*t"): letters followed by asterisks = bad.
    if (/[a-z]\*/.test(n)) return true;
    return !!n && re.test(n.replace(/\*/g, ''));
  };
}

export function parseLyrics(text: string): LyricLine[] {
  const out: LyricLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const times = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)].map(m => +m[1] * 60 + +m[2]);
    const t = raw.replace(/\[[^\]]*\]|<[^>]*>/g, '').trim();
    if (!times.length) { if (t) out.push({ time: null, text: t }); continue; }
    for (const time of times) out.push({ time, text: t });
  }
  return out.sort((a, b) => (a.time ?? Infinity) - (b.time ?? Infinity));
}

export const countBad = (lines: LyricLine[], isBad: (w: string) => boolean) =>
  lines.reduce((n, l) => n + l.text.split(/\s+/).filter(isBad).length, 0);

export function detect(words: Word[], lines: LyricLine[], isBad: (w: string) => boolean, duration: number): Flag[] {
  const flags: Flag[] = words.filter(w => isBad(w.text)).map(w => ({ start: w.start, end: w.end, word: w.text.trim(), source: 'whisper' }));
  const used = new Set<Flag>();
  // Synced lyrics cross-check: bad words in a line that Whisper didn't catch become suggestions.
  // ponytail: picks the transcribed word at the same relative position in the line; forced alignment if this proves too sloppy.
  const timed = lines.filter(l => l.time !== null);
  timed.forEach((line, i) => {
    const t0 = line.time!, t1 = Math.min(timed[i + 1]?.time ?? duration, t0 + 10);
    const toks = line.text.split(/\s+/);
    const inLine = words.filter(w => w.start >= t0 - 0.3 && w.start < t1);
    toks.forEach((tok, k) => {
      if (!isBad(tok)) return;
      const hit = flags.find(f => !used.has(f) && f.source === 'whisper' && f.end >= t0 - 0.5 && f.start <= t1 + 0.5 && norm(f.word) === norm(tok));
      if (hit) return void used.add(hit);
      const near = inLine[Math.floor((k / toks.length) * inLine.length)];
      const est = t0 + ((k + 0.5) / toks.length) * (t1 - t0);
      const f: Flag = near ? { start: near.start, end: near.end, word: tok, source: 'lyrics' } : { start: est - 0.25, end: est + 0.25, word: tok, source: 'lyrics' };
      if (!flags.some(g => g.start < f.end && g.end > f.start)) flags.push(f);
    });
  });
  return flags.sort((a, b) => a.start - b.start);
}

/**
 * Repeat style: the word sung again over each span is the nearest earlier word that isn't censored itself (so
 * "fucking bitch" never replays "fucking"). More than `maxGap` seconds back it's likely another line: no source,
 * and that span falls back to a vocal dropout.
 */
export function repeatSources<S extends { start: number; end: number }>(words: Word[], spans: S[], maxGap = 2) {
  const tol = 0.02; // Whisper word ends touch the next word's start; don't call that an overlap
  const censored = (w: Word) => spans.some(s => w.start < s.end - tol && w.end > s.start + tol);
  return spans.map(span => {
    const prev = words.filter(w => w.end <= span.start + tol && w.end > w.start && !censored(w)).at(-1);
    return { ...span, src: prev && span.start - prev.end <= maxGap ? { start: prev.start, end: prev.end } : undefined };
  });
}
