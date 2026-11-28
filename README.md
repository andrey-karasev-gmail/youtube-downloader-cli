# youtube-downloader-cli

Download a YouTube video from the command line — without ads, without an account, without a player.

## How it works

NewPipe (the Android app this idea comes from) does not play YouTube's web player at all: it asks YouTube for the video's **direct media stream URLs** and downloads those. Ads live in the player, so skipping the player skips the ads. This tool does the same thing in TypeScript, using [`@distube/ytdl-core`](https://github.com/distubejs/ytdl-core) (the maintained fork of ytdl-core) to extract the streams.

## Install

```sh
npm install
npm run build
npm link        # makes `yt-dl` available everywhere, or use `npm start -- <url>`
```

Requires Node 18+. `ffmpeg` is optional but recommended: it merges the separate video/audio streams of high-quality videos (1080p and up usually ship as separate streams) and powers `--mp3`.

## Usage

```sh
yt-dl <youtube-url>                          # best quality, saves to ./downloads
yt-dl <url> --quality 720p --out ~/Videos
yt-dl <url> --audio                          # audio only
yt-dl <url> --audio --mp3                    # audio only, converted to MP3
yt-dl <url> --info                           # show title, length, formats — download nothing
yt-dl <url> --duration 60                    # capture 60 seconds of a live stream
yt-dl <url> --max-size 48                    # best quality that fits in 48 MB (e.g. Telegram's 50 MB file limit)
```

Live streams have no end, so download them with `--duration <seconds>` — otherwise the capture runs until you stop it with Ctrl+C.

The file is named after the video title. If a file with that name already exists, `(1)`, `(2)`, … is appended.

## Notes

- Works with regular videos, Shorts, and livestream recordings (`/live/` links). A stream that is live **right now** downloads from the moment you start it.
- `--max-size <MB>` picks the best video+audio combination whose total size fits the cap (video quality wins over audio quality). If nothing fits, it says so and prints the smallest available size — try `--audio` or a bigger cap. Live streams have no known size, so `--max-size` does not apply to them; use `--duration` instead.
- Age-restricted and private videos need a signed-in session — not supported.
- YouTube changes its internals from time to time; if a download fails, update the extractor: `npm update @distube/ytdl-core`.
- Download videos for personal use and respect the creator's rights.

## License

MIT
