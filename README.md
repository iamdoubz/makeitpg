<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="logo-full.svg" />
    <img src="logo-full-light.svg" alt="Make it PG" width="420" />
  </picture>
</h1>

Make clean versions of explicit songs, entirely in the browser. The audio never leaves the device (unless you run the optional [processing server](#processing-server-optional) on your own network); only artist/title go out for the lyrics lookup. See [SPEC.md](SPEC.md).

```sh
npm install
npm run dev      # http://localhost:5173
npm test         # detection + censor unit tests
npm run build    # static site in dist/
```

## Self-hosting

Set your site's address for link previews (the Open Graph image needs an absolute URL): edit `VITE_SITE_URL` in `.env`, or build with `VITE_SITE_URL=https://makeitpg.example.com npm run build`.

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

## Processing server (optional)

A small Node server that runs vocal separation and transcription on a GPU on your network, so slow laptops and phones don't have to. It also serves the app: open `http://<server>:8080` instead of the public site, and **Settings → Use processing server** appears (on by default). Review and export still happen in the browser. If the server fails mid-song, the browser does that step itself.

It has no login, so keep it on your LAN; don't expose it to the internet.

**Ubuntu 22.04+ with an NVIDIA GPU**

1. Node 22 or newer installed system-wide (e.g. from [NodeSource](https://github.com/nodesource/distributions)). Ubuntu's own `nodejs` package is too old.
2. An NVIDIA driver that supports CUDA 13 (`nvidia-smi` shows "CUDA Version: 13.x"), plus the CUDA 13 libraries and cuDNN 9. ONNX Runtime 1.30's GPU build needs CUDA 13.0 or newer. Install only the libraries, not the `cuda`/`cuda-drivers` metapackages (they replace the driver):

   ```sh
   wget https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2204/x86_64/cuda-keyring_1.1-1_all.deb
   sudo dpkg -i cuda-keyring_1.1-1_all.deb && sudo apt update
   sudo apt install cuda-libraries-13-0 cudnn9-cuda-13
   ldconfig -p | grep -E 'libcublasLt\.so\.13|libcudnn\.so\.9'   # both should show up
   ```

3. Install and build (on Linux x64, `npm ci` also downloads ONNX Runtime's CUDA files):

   ```sh
   sudo git clone <this repo> /opt/makeitpg && cd /opt/makeitpg
   sudo npm ci
   sudo npm run build && sudo npm run build:server
   ```

4. Start it on boot with systemd:

   ```sh
   sudo cp server/makeitpg-server.service /etc/systemd/system/
   sudo systemctl enable --now makeitpg-server
   sudo ufw allow 8080/tcp              # only if ufw is on
   journalctl -u makeitpg-server -f     # logs
   ```

   The first start downloads the vocal model (~172MB) into `/var/cache/makeitpg`, then logs `Ready on cuda`. If it says it's falling back to CPU, the log line before it says which CUDA library it couldn't load. `curl http://localhost:8080/api/health` shows the device too.

**Behind nginx.** To put it behind nginx (for a hostname or HTTPS on your LAN), bind the server to localhost so nginx is the only way in: `sudo systemctl edit makeitpg-server`, add `[Service]` and `Environment=HOST=127.0.0.1`, then restart it. Then proxy everything to it:

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    client_max_body_size 512m;     # the default 1m rejects song uploads (~85 MB for 4 minutes)
    proxy_request_buffering off;   # pass uploads straight through
    proxy_buffering off;           # progress reaches the browser as it happens
    proxy_read_timeout 1h;         # a song waiting behind another gets no data for a while
}
```

Don't add the `Cross-Origin-*` headers in nginx too: the server already sends them, and duplicates can break them. If the upload limit is too low, the app quietly falls back to processing in the browser; the server's log shows a `separate: … in …s` line for each song it handled.

**Update:** `cd /opt/makeitpg && sudo git pull && sudo npm ci && sudo npm run build && sudo npm run build:server && sudo systemctl restart makeitpg-server`

**Settings** (environment variables, in the service file): `PORT` (8080), `HOST` (0.0.0.0), `MAKEITPG_DEVICE` (`cuda` on Linux x64, otherwise `cpu`; `dml` for DirectML on Windows exists but currently can't load the vocal model). Without systemd, `npm run server` works too and caches models in `~/.cache/makeitpg`.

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
