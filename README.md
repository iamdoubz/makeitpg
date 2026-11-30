<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="logo-full.svg" />
    <img src="logo-full-light.svg" alt="Make it PG" width="420" />
  </picture>
</h1>

Make clean versions of explicit songs, entirely in the browser. The audio never leaves the device; only artist/title go out for the lyrics lookup. See [SPEC.md](SPEC.md).

```sh
npm install
npm run dev      # http://localhost:5173
npm test         # detection + censor unit tests
npm run build    # static site in dist/
```

## Self-hosting

Serve `dist/` as static files with these headers on every response (multithreaded WASM needs them):

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

The build also writes Brotli (`.br`) and gzip (`.gz`) copies of every text and WASM file. Let the server send those directly (`precompressed` in Caddy; `gzip_static` and `brotli_static` in nginx, the latter needs the ngx_brotli module), and the 27 MB speech-engine WASM file downloads as 4 MB.

Optional: proxy a [dumb](https://github.com/rramiachraf/dumb) instance under the same origin so the lyrics fallback works without CORS, then set **Settings → dumb instance URL** to `/dumb`.

**Caddy**

```caddy
makeitpg.example.com {
	header Cross-Origin-Opener-Policy same-origin
	header Cross-Origin-Embedder-Policy require-corp
	handle_path /dumb/* {
		reverse_proxy dumb:5555
	}
	handle {
		root * /srv/makeitpg/dist
		file_server {
			precompressed br gzip
		}
	}
}
```

**nginx**

```nginx
add_header Cross-Origin-Opener-Policy same-origin always;
add_header Cross-Origin-Embedder-Policy require-corp always;
location /dumb/ { proxy_pass http://dumb:5555/; }
location / {
  root /srv/makeitpg/dist;
  gzip_static on;
  brotli_static on;  # ngx_brotli module
  try_files $uri /index.html;
}
```

## Notes

- First run downloads models (vocal separation ~172MB, speech ~100MB–1GB depending on size); they're cached in Cache Storage afterwards.
- Detection is only as good as the transcript: always review before exporting. Synced lyrics from lrclib add suggestions (amber regions) for words Whisper missed.

## Screenshots

**Choose a song.** Drop in an audio file. Settings pick the speech model, MP3 bitrate and word list.

![Start screen with the drop zone and settings](docs/screenshots/start.jpg)

**Review.** Flagged words show up as regions on the waveform and in a list. Listen to each one, untick it, delete it, or drag across the waveform to add your own.

![Review step with the waveform and flagged words](docs/screenshots/review.jpg)

**Export.** Pick a censor style, preview it, and download an MP3 or WAV.

![Export step with the five censor styles](docs/screenshots/export.jpg)
