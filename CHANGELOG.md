# Changelog

Versions are `YEAR.MONTH.N`: `N` starts at 0 and goes up by one with each release, and resets to 0 when a new month starts. For example, `2026.11.3` is followed by `2026.12.0`, and `2026.12.4` is followed by `2027.1.0`. The month has no leading zero, because npm doesn't allow version numbers like `01`.

Every release gets a section saying what changed and why. Changes merged but not yet released go under **Unreleased** at the top.

## Unreleased

## 2026.11.4 (2026-11-30)

Link previews when the site is shared, and nginx setup for the processing server.

### Added

- **Link previews.** Sharing the site's link in chat apps and social media now shows a preview card with the logo, title and description (Open Graph and Twitter card tags). Crawlers need an absolute image URL, so the site's address comes from `VITE_SITE_URL` in `.env` (default `https://mipg.dou.bet`); self-hosters set their own when building.
- **nginx setup for the processing server** in the README: a `location` block with the upload size, buffering and timeout settings it needs. With nginx's defaults, song uploads are rejected and the app quietly does the work in the browser instead.

## 2026.11.3 (2026-11-30)

An optional processing server that does the heavy work on a GPU on your network, and a fix for in-browser transcription behind a strict CSP.

### Added

- **Processing server** (optional): a small Node server you run on a machine on your network, ideally one with an NVIDIA GPU, that does vocal separation and transcription for the app, so slow laptops and phones don't have to. It serves the app itself, so you open it at `http://<server>:8080` and **Settings → Use processing server** appears. Review and export stay in the browser, and if the server fails, the browser takes over. Includes a systemd service file for starting it on boot. See the README for setup.
- **Screenshots** at the bottom of the README (choose a song, review, export), so people can see the app before running it.

### Fixed

- **In-browser transcription behind a strict CSP.** transformers.js re-cached the speech engine's files itself and loaded its script from a `blob:` URL, which a `script-src 'self'` policy blocks, so transcription failed with "no available backend found". It now loads the script directly; the service worker already caches it for offline use.

## 2026.11.2 (2026-11-30)

A new Repeat censor style that sings the previous word over the bad one, and a real progress bar while transcribing.

### Added

- **Repeat** censor style: sings the word before the bad word again in its place, so "at your bitch" becomes "at your your". It uses the nearest earlier word that isn't censored itself, so "fucking bitch" never replays "fucking". A plain copy sounded like a skipping CD, because Whisper's word edges are off by about 0.1 s: the copy lost its first consonant and was butted straight against the original. So Repeat finds the real word edges in the separated vocal, starts the copy where the bad word really starts, stretches it to the bad word's length without changing its pitch, and follows the bad word's loudness. If there's no clean word within 2 seconds before, that word gets a plain vocal dropout instead.
- **Transcription progress bar.** The "Transcribing vocals" step showed only an animated bar with no indication of how far along it was. It now fills as Whisper works through the song: one step per 30-second chunk, and within each chunk by how far into it Whisper has reached.

## 2026.11.1 (2026-11-30)

Censoring now lands on the word instead of a word late, the default word list is kid-friendly, and MP3s export at up to 320 kbps.

### Added

- **MP3 bitrate** setting: 320, 256, 224, 192 or 128 kbps. The default is now 320 kbps (it was fixed at 192), so clean versions keep as much of the original's quality as MP3 allows.
- The build writes precompressed `.br` (Brotli) and `.gz` (gzip) copies of every text and WASM file, so the server can send them without compressing on each request. Brotli shrinks the 27 MB speech-engine WASM file to 4.0 MB, against 6.6 MB with gzip. To use them, nginx needs `gzip_static on;` and `brotli_static on;` (the second needs the ngx_brotli module).

### Changed

- The default bad-word list is now kid-friendly. It adds George Carlin's seven words and his later additions (piss, tits, fart, turd), mild swears (damn, hell, crap), more sexual terms, and more slurs. Words whose letters start innocent words ("tit" and "title", "fart" and "farther") are listed form by form, so they don't flag those. If you saved a custom list, click **Reset word list** to get the new defaults.

### Fixed

- Censoring now lands on the word instead of one word late. transformers.js gave every word the timing of the word after it, so a dropout started at the end of the bad word ("stri" stayed audible) and ran into the next one. The build now patches that bug in transformers.js. Checked against synthesized speech with known word positions: "strip" moved from 2.08 s to 1.86 s, against a true start of 1.89 s.
- Every form label now names its control with `for` as well as wrapping it, as MDN recommends, because some screen readers miss the wrapped-only link.
- Works under a Content-Security-Policy that blocks inline scripts: the form's inline `onsubmit` handler moved into `main.ts`.

## 2026.11.0 (2026-11-29)

The first release: everything built so far.

### Added

- **Clean songs in the browser.** Upload one song and download a clean version. The audio never leaves the device, so there's no upload to wait on and nothing to trust a server with.
- **Automatic detection.** HTDemucs separates the vocals, and Whisper transcribes them with word timings. Transcribing the isolated vocals instead of the full mix makes it much more accurate on sung lyrics.
- **Lyrics lookup** from lrclib, then an optional self-hosted dumb instance, then a paste box. Bad words that appear in the lyrics but that Whisper missed are suggested as flags, because Whisper often mishears sung profanity.
- **Review step.** Flags appear as regions on the waveform. You can toggle them, move or resize them, delete them, add your own, and listen to each one before exporting, because no detector is perfect.
- **Four censor styles:** vocal dropout (the default), mute, bleep, and reverse. Each uses a 40ms fade so the cut isn't abrupt.
- **Fill the gap** (an option, off by default, vocal dropout only). Removing the vocal from a loud master leaves a dip in volume. This boosts the music to fill that dip, at the cost of making the whole song a few dB quieter. It's off by default because of that cost.
- **Editable bad-word list** with `*` wildcards, saved in the browser.
- **MP3 or WAV export.**
- **Choice of Whisper model**, from tiny to medium, with small as the default.
- **Installable PWA** that works offline, except for the lyrics lookup. The models are cached after the first run.
- **Light and dark themes** that follow the system setting.

