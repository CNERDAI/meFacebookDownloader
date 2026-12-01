# meFacebookDownloader

Download authorized public Facebook videos as MP4, WebM, MP3, or M4A. Collect the description, metadata, and a time-coded transcript alongside the download or with Details only.

[Open meFacebookDownloader](https://mefacebookdownloader.cnerd.ai/) · [meYouTubeDownloader](https://github.com/CNERDAI/meYouTubeDownloader)

![The Facebook downloader with its blue Download tab and upper-left app switcher](docs/images/facebook-downloader.png)

## Using the app

1. Paste a public Facebook Watch, page video, single-video post, or Reel URL and select **Find video**. Facebook share links work when they redirect to a supported public video. If a link requires signing in, try the direct public video URL.
2. Pick a format and quality. Post text, video details, and transcription are included by default. Select **Captions first** or **Full audio transcription**. Captions first uses source captions when Facebook provides them and can transcribe the audio with whisper.cpp when captions are unavailable.
3. Open **Library** to revisit saved history and transcripts on this browser. Select **Get post text and transcript** on an older item collected without details. Use **Copy** or **Save** to export text, Markdown, or JSON. Media files go to your browser’s download folder. The switcher opens the other downloader, which has its own Library and Settings.

Only download content you own or have permission to use.

## Run locally

Requires Node.js 22+, FFmpeg, and yt-dlp. For full audio transcription, install whisper.cpp and set `WHISPER_BINARY` and `WHISPER_MODEL` to the executable and model paths. Use `YTDLP_BINARY` if the app cannot find your yt-dlp executable.

```sh
git clone https://github.com/CNERDAI/meFacebookDownloader.git
cd meFacebookDownloader
npm ci
npm run dev:full
```

Open `http://127.0.0.1:3010`. In development the API listens on port 3011. After building, `npm run start:prod` serves the app and API on port 3010.

## Self-host with Docker

Copy `.env.example` to `.env`, then run:

```sh
npm ci
npm run build
docker compose up -d --build
```

Docker provides FFmpeg, a checksum-verified yt-dlp, and whisper.cpp with its multilingual small model. The service binds to loopback on host port 3010. For internet hosting, configure an HTTPS reverse proxy or tunnel and decide who may use the server’s download and transcription resources. `YTDLP_PROXY` configures an optional server-side outbound proxy. Keep its credentials in the deployment environment. A fresh image build can refresh yt-dlp via the `YTDLP_REFRESH_DATE` build argument.

## API

- `GET /api/health` reports the version and media/transcription readiness.
- `POST /api/facebook/info` accepts `{ "url": "https://www.facebook.com/watch/?v=..." }` and returns the canonical `sourceUrl` and available qualities.
- `POST /api/facebook/jobs` accepts the returned URL as `url`, plus `format`, `quality`, and optional `mergeQuality`, `includeDetails`, and `transcriptMode` (`captions-first` or `audio`).
- `GET /api/facebook/jobs/:jobId/status`, `/file`, and `/details` return progress, the media attachment, and collected details respectively. Details-only jobs have no media attachment.
- `POST /api/facebook/jobs/:jobId/details/retry` retries enrichment on a retained job. `POST /api/facebook/jobs/:jobId/complete` acknowledges file receipt and allows cleanup. Jobs and media expire after the configured retention period.

## Development checks

Run `npm run lint`, `npm test`, and `npm run build`. With the app running, `npm run smoke:download` performs a real Facebook download. Set `SMOKE_VIDEO_URL`, `SMOKE_FORMAT`, and `SMOKE_DETAILS=1` to test a specific authorized video, output format, or transcript.

[MIT License](LICENSE). Developed by CNerd dba of LandWorks Services LLC by Michael Kintner.
