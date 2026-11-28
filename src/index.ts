#!/usr/bin/env node
/**
 * yt-dl — download a YouTube video from the command line, without ads.
 *
 * How it works (the NewPipe approach): instead of loading YouTube's player
 * — which is where ads live — the tool asks YouTube for the video's direct
 * media stream URLs and downloads those. No account, no player, no ads.
 * The stream extraction is done by @distube/ytdl-core (v5), the maintained
 * fork of ytdl-core.
 *
 * Usage:
 *   yt-dl <url> [--quality 1080p|720p|highest|lowest] [--out dir] [--max-size <MB>]
 *   yt-dl <url> --audio [--mp3]
 *   yt-dl <url> --info
 */
import { createWriteStream, existsSync, mkdirSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { Ytdl, chooseFormat, parseVideoId, Quality } from '@distube/ytdl-core';
import type { VideoFormat, VideoInfo } from '@distube/ytdl-core';

interface Options {
  url: string;
  quality: string;
  outDir: string;
  audioOnly: boolean;
  mp3: boolean;
  info: boolean;
  /** Seconds to capture, then stop. Mainly for live streams, which never end on their own. */
  duration: number | undefined;
  /** Cap the total download size, in megabytes (e.g. 48 for Telegram's 50 MB file limit). */
  maxSizeMB: number | undefined;
}

const USAGE = `yt-dl — download a YouTube video without ads

Usage:
  yt-dl <url> [--quality <label|highest|lowest>] [--out <dir>] [--max-size <MB>]
  yt-dl <url> --audio [--mp3]
  yt-dl <url> --info

Options:
  --quality <label>  Video quality: 1080p, 720p, 480p, highest (default), lowest
  --out <dir>        Output directory (default: ./downloads)
  --audio            Download audio only
  --mp3              Convert audio to MP3 (needs ffmpeg; implies --audio)
  --info             Print video info and available formats, download nothing
  --duration <sec>   Capture only this many seconds, then stop (for live streams)
  --max-size <MB>    Cap the total download size (e.g. 48 for Telegram's 50 MB file limit)
  --help             Show this help`;

function parseArgs(argv: string[]): Options {
  const positional: string[] = [];
  const opts: Options = {
    url: '',
    quality: 'highest',
    outDir: './downloads',
    audioOnly: false,
    mp3: false,
    info: false,
    duration: undefined,
    maxSizeMB: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else if (arg === '--audio') {
      opts.audioOnly = true;
    } else if (arg === '--mp3') {
      opts.audioOnly = true;
      opts.mp3 = true;
    } else if (arg === '--info') {
      opts.info = true;
    } else if (arg === '--duration') {
      const seconds = Number(argv[++i]);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        console.error('--duration needs a positive number of seconds.');
        process.exit(1);
      }
      opts.duration = seconds;
    } else if (arg === '--max-size') {
      const mb = Number(argv[++i]);
      if (!Number.isFinite(mb) || mb <= 0) {
        console.error('--max-size needs a positive number of megabytes.');
        process.exit(1);
      }
      opts.maxSizeMB = mb;
    } else if (arg === '--quality') {
      opts.quality = argv[++i] ?? 'highest';
    } else if (arg === '--out') {
      opts.outDir = argv[++i] ?? './downloads';
    } else if (arg.startsWith('--duration=')) {
      const seconds = Number(arg.slice('--duration='.length));
      if (!Number.isFinite(seconds) || seconds <= 0) {
        console.error('--duration needs a positive number of seconds.');
        process.exit(1);
      }
      opts.duration = seconds;
    } else if (arg.startsWith('--max-size=')) {
      const mb = Number(arg.slice('--max-size='.length));
      if (!Number.isFinite(mb) || mb <= 0) {
        console.error('--max-size needs a positive number of megabytes.');
        process.exit(1);
      }
      opts.maxSizeMB = mb;
    } else if (arg.startsWith('--quality=')) {
      opts.quality = arg.slice('--quality='.length);
    } else if (arg.startsWith('--out=')) {
      opts.outDir = arg.slice('--out='.length);
    } else if (arg.startsWith('-')) {
      console.error(`Unknown option: ${arg}\n\n${USAGE}`);
      process.exit(1);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) {
    console.error(positional.length === 0 ? 'Missing YouTube URL.' : 'Give exactly one URL.');
    console.error(`\n${USAGE}`);
    process.exit(1);
  }
  opts.url = positional[0];
  return opts;
}

function sanitizeFilename(name: string): string {
  return name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180) || 'video';
}

function uniquePath(dir: string, base: string, ext: string): string {
  let candidate = path.join(dir, `${base}.${ext}`);
  let n = 1;
  while (existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${n}).${ext}`);
    n++;
  }
  return candidate;
}

function heightOf(f: VideoFormat): number {
  return f.height ?? 0;
}

function containerRank(f: VideoFormat): number {
  // Prefer mp4 (easiest to merge and play), then webm, then transport streams.
  return f.container === 'mp4' ? 0 : f.container === 'webm' ? 1 : 2;
}

function byQualityDesc(a: VideoFormat, b: VideoFormat): number {
  return (
    heightOf(b) - heightOf(a) ||
    containerRank(a) - containerRank(b) ||
    (b.bitrate ?? 0) - (a.bitrate ?? 0)
  );
}

/** Best combined (video+audio in one file) format for the requested quality. */
function pickCombinedFormat(
  formats: readonly VideoFormat[],
  quality: string,
  maxBytes?: number,
): VideoFormat | undefined {
  const combined = formats
    .filter((f) => f.hasVideo && f.hasAudio && !f.isDrm && !f.isOtf)
    .filter((f) => maxBytes === undefined || (f.contentLength !== undefined && f.contentLength <= maxBytes))
    .sort(byQualityDesc);
  if (combined.length === 0) return undefined;
  if (quality === 'lowest') return combined[combined.length - 1];
  if (quality === 'highest') return combined[0];
  const exact = combined.find((f) => f.qualityLabel === quality);
  if (exact) return exact;
  const wanted = Number.parseInt(quality, 10);
  if (!Number.isNaN(wanted)) {
    const atOrBelow = combined.filter((f) => heightOf(f) <= wanted);
    if (atOrBelow.length > 0) return atOrBelow[0];
  }
  return combined[0];
}

/** Video-only formats in preference order for the requested quality. */
function rankedVideoOnly(formats: readonly VideoFormat[], quality: string): VideoFormat[] {
  const videoOnly = formats
    .filter((f) => f.hasVideo && !f.hasAudio && !f.isDrm && !f.isOtf)
    .sort(byQualityDesc);
  if (videoOnly.length === 0) return [];
  if (quality === 'lowest') return [...videoOnly].reverse();
  if (quality === 'highest') return videoOnly;
  const exact = videoOnly.find((f) => f.qualityLabel === quality);
  if (exact) return [exact, ...videoOnly.filter((f) => f !== exact)];
  const wanted = Number.parseInt(quality, 10);
  if (!Number.isNaN(wanted)) {
    const atOrBelow = videoOnly.filter((f) => heightOf(f) <= wanted);
    if (atOrBelow.length > 0) return atOrBelow;
  }
  return videoOnly;
}

function pickVideoOnlyFormat(
  formats: readonly VideoFormat[],
  quality: string,
  maxBytes?: number,
): VideoFormat | undefined {
  const ranked = rankedVideoOnly(formats, quality).filter(
    (f) => maxBytes === undefined || (f.contentLength !== undefined && f.contentLength <= maxBytes),
  );
  return ranked[0];
}

/**
 * Best (video-only, audio-only) pair whose combined size fits the cap.
 * Video quality wins: the outer loop walks videos best-first, and for each
 * video takes the best audio that still fits the remaining budget.
 */
function pickVideoAudioPair(
  formats: readonly VideoFormat[],
  quality: string,
  maxBytes: number,
): { video: VideoFormat; audio: VideoFormat } | undefined {
  const videos = rankedVideoOnly(formats, quality).filter((f) => f.contentLength !== undefined);
  const audios = formats
    .filter((f) => f.hasAudio && !f.hasVideo && !f.isDrm && !f.isOtf && f.contentLength !== undefined)
    .sort((a, b) => (b.audioBitrate ?? 0) - (a.audioBitrate ?? 0));
  for (const video of videos) {
    for (const audio of audios) {
      if (video.contentLength! + audio.contentLength! <= maxBytes) return { video, audio };
    }
  }
  return undefined;
}

/** Smallest video+audio total size available (combined or separate streams). */
function smallestVideoSize(formats: readonly VideoFormat[]): number | undefined {
  const sizes: number[] = [];
  for (const f of formats) {
    if (f.hasVideo && f.hasAudio && !f.isDrm && !f.isOtf && f.contentLength !== undefined) {
      sizes.push(f.contentLength);
    }
  }
  const videoSizes = formats
    .filter((f) => f.hasVideo && !f.hasAudio && !f.isDrm && !f.isOtf && f.contentLength !== undefined)
    .map((f) => f.contentLength!);
  const audioSizes = formats
    .filter((f) => f.hasAudio && !f.hasVideo && !f.isDrm && !f.isOtf && f.contentLength !== undefined)
    .map((f) => f.contentLength!);
  if (videoSizes.length > 0 && audioSizes.length > 0) {
    sizes.push(Math.min(...videoSizes) + Math.min(...audioSizes));
  }
  return sizes.length > 0 ? Math.min(...sizes) : undefined;
}

function pickAudioFormat(formats: readonly VideoFormat[], maxBytes?: number): VideoFormat | undefined {
  const audioOnly = formats.filter((f) => f.hasAudio && !f.hasVideo && !f.isDrm && !f.isOtf);
  if (maxBytes !== undefined) {
    return audioOnly
      .filter((f) => f.contentLength !== undefined && f.contentLength <= maxBytes)
      .sort((a, b) => (b.audioBitrate ?? 0) - (a.audioBitrate ?? 0))[0];
  }
  try {
    return chooseFormat(formats, { quality: Quality.HighestAudio });
  } catch {
    return audioOnly.sort((a, b) => (b.audioBitrate ?? 0) - (a.audioBitrate ?? 0))[0];
  }
}

function hasFfmpeg(): Promise<boolean> {
  return new Promise((resolve) => {
    const proc = spawn('ffmpeg', ['-version']);
    proc.on('error', () => resolve(false));
    proc.on('exit', (code) => resolve(code === 0));
  });
}

function formatSize(bytes: number | undefined): string {
  if (!bytes) return 'unknown size';
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;
}

function downloadStream(
  yt: Ytdl,
  info: VideoInfo,
  format: VideoFormat,
  dest: string,
  label: string,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let lastShown = 0;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      process.stdout.write('\n');
      resolve();
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const stream = yt.download(info, {
      format,
      signal,
      onProgress: ({ downloaded, total }) => {
        const now = Date.now();
        if (now - lastShown < 200 && downloaded !== total) return;
        lastShown = now;
        if (total !== undefined && total > 0) {
          const pct = ((downloaded / total) * 100).toFixed(1);
          process.stdout.write(
            `\r  ${label}: ${pct}% (${formatSize(downloaded)} / ${formatSize(total)})   `,
          );
        } else {
          process.stdout.write(`\r  ${label}: ${formatSize(downloaded)} downloaded   `);
        }
      },
      onRetry: ({ attempt, reason }) => {
        process.stdout.write(`\n  (retry ${attempt}: ${reason})`);
      },
    });
    const file = createWriteStream(dest);
    stream.on('error', (err) => {
      file.close();
      // A stop requested with --duration ends the download on purpose.
      if (signal?.aborted) done();
      else fail(err);
    });
    file.on('error', fail);
    file.on('finish', done);
    stream.pipe(file);
    signal?.addEventListener(
      'abort',
      () => {
        try {
          stream.destroy();
        } catch {
          // Already closed; the file handlers below settle the promise.
        }
        if (!file.writableEnded) {
          try {
            file.end();
          } catch {
            // Already closed; the file handlers settle the promise.
          }
        }
      },
      { once: true },
    );
  });
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args);
    let stderr = '';
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    proc.on('error', reject);
    proc.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg failed (exit ${code}): ${stderr.slice(-500)}`));
    });
  });
}

function printInfo(info: VideoInfo): void {
  const d = info.videoDetails;
  const minutes = Math.floor(d.lengthSeconds / 60);
  const seconds = d.lengthSeconds % 60;
  const isLiveStream = info.formats.some((f) => f.isLive);
  console.log(`Title:    ${d.title}`);
  console.log(`Channel:  ${d.author.name}`);
  console.log(`Length:   ${minutes}:${String(seconds).padStart(2, '0')} (${d.lengthSeconds}s)`);
  console.log(`Views:    ${d.viewCount ?? '—'}`);
  console.log(
    `Live:     ${d.isLive ? 'currently live' : isLiveStream ? 'livestream recording' : 'no'}`,
  );
  console.log(`Video ID: ${d.id}`);
  console.log('');
  console.log('Formats (itag | container | quality | video+audio | approx size):');
  for (const f of info.formats) {
    const size = f.contentLength ? formatSize(f.contentLength) : '—';
    console.log(
      `  ${String(f.itag).padEnd(4)} ${f.container.padEnd(5)} ${(f.qualityLabel ?? 'audio').padEnd(7)} ` +
        `${f.hasVideo && f.hasAudio ? 'both ' : f.hasVideo ? 'video' : 'audio'} ${size}`,
    );
  }
}

/**
 * Discover YouTube's current player version.
 *
 * @distube/ytdl-core 5.2.1 discovers it the same way — it fetches
 * youtube.com/iframe_api and looks for `player/<8 hex>/` — but YouTube now
 * serves that script with escaped slashes (`player\/b485e332\/`), so the
 * library's regex finds nothing and every lookup fails with
 * "Could not find the current player version". This tolerant regex accepts
 * the optional backslash, and the ID is passed to `new Ytdl({ playerId })`,
 * which pins the player version and skips the library's broken discovery.
 * The ID rolls a few times a week, so it is discovered fresh on every run.
 */
async function discoverPlayerId(): Promise<string | undefined> {
  try {
    const res = await fetch('https://www.youtube.com/iframe_api', {
      headers: { Cookie: 'SOCS=CAI' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return undefined;
    const text = await res.text();
    // YouTube escapes the slashes in this script (player\/<id>\/), so
    // unescape them before matching.
    const cleaned = text.split('\\/').join('/');
    return /player\/([\da-f]{8})/u.exec(cleaned)?.[1];
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  if (parseVideoId(opts.url) === undefined) {
    console.error('That does not look like a YouTube video URL.');
    process.exit(1);
  }

  const playerId = await discoverPlayerId();
  if (playerId) console.log(`Player version: ${playerId}`);
  const yt = new Ytdl(playerId ? { playerId } : {});
  console.log('Fetching video info…');
  let info: VideoInfo;
  try {
    info = await yt.getInfo(opts.url);
  } catch (err) {
    console.error(`Could not read that video: ${(err as Error).message}`);
    console.error(
      'Age-restricted or private videos need a signed-in session, which this tool does not support.',
    );
    process.exit(1);
  }

  const title = sanitizeFilename(info.videoDetails.title);

  if (opts.info) {
    printInfo(info);
    return;
  }

  if (info.videoDetails.isLive) {
    console.log(
      opts.duration !== undefined
        ? 'Note: this stream is live right now — capturing from this point on.'
        : 'Note: this stream is live right now — it has no end, so the download runs until you stop it (Ctrl+C) or pass --duration <seconds>.',
    );
  }

  const maxBytes =
    opts.maxSizeMB !== undefined ? Math.round(opts.maxSizeMB * 1024 * 1024) : undefined;
  if (maxBytes !== undefined && info.videoDetails.isLive) {
    console.error('--max-size cannot be verified for a live stream: its size is unknown until it ends.');
    console.error('Use --duration <seconds> to capture a bounded slice instead.');
    process.exit(1);
  }

  mkdirSync(opts.outDir, { recursive: true });
  const ffmpeg = await hasFfmpeg();

  // For live streams (or a bounded slice of any video): stop after N seconds.
  // The timer is unref'd, so it never holds the process open after a normal finish.
  const stop = opts.duration !== undefined ? new AbortController() : undefined;
  if (stop) {
    setTimeout(() => stop.abort(), opts.duration! * 1000).unref();
    console.log(`Capturing the next ${opts.duration}s, then stopping.`);
  }

  if (opts.audioOnly) {
    const audio = pickAudioFormat(info.formats, maxBytes);
    if (!audio) {
      if (maxBytes !== undefined) {
        console.error(`No audio stream fits within --max-size ${opts.maxSizeMB} MB.`);
      } else {
        console.error('No audio stream found for this video.');
      }
      process.exit(1);
    }
    const ext = audio.container === 'mp4' ? 'm4a' : audio.container;
    const dest = uniquePath(opts.outDir, title, ext);
    console.log(`Audio: ${audio.audioBitrate ?? '?'} kbps, ${audio.container} — ${info.videoDetails.title}`);
    await downloadStream(yt, info, audio, dest, 'audio', stop?.signal);
    if (opts.mp3) {
      if (!ffmpeg) {
        console.error('ffmpeg is not installed, so --mp3 cannot convert. Kept the original file.');
        console.log(`Saved: ${dest}`);
        return;
      }
      const mp3Path = dest.replace(/\.[^.]+$/, '.mp3');
      // With --max-size, the MP3 itself must fit the cap: re-encode at a
      // bitrate derived from the cap and the video length (the source audio
      // alone fitting the cap is not enough — MP3 at q:a 2 runs ~190 kbps).
      // Without a cap, keep the quality-based VBR encode.
      const mp3Args =
        maxBytes !== undefined
          ? [
              '-y',
              '-i',
              dest,
              '-vn',
              '-c:a',
              'libmp3lame',
              '-b:a',
              `${Math.max(48, Math.min(192, Math.floor(((maxBytes * 8) / info.videoDetails.lengthSeconds / 1000))))}k`,
              mp3Path,
            ]
          : ['-y', '-i', dest, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', mp3Path];
      console.log('Converting to MP3…');
      await runFfmpeg(mp3Args);
      rmSync(dest);
      console.log(`Saved: ${mp3Path}`);
    } else {
      console.log(`Saved: ${dest}`);
    }
    return;
  }

  // Video: prefer a single combined stream; otherwise merge best video + audio with ffmpeg.
  const combined = pickCombinedFormat(info.formats, opts.quality, maxBytes);
  if (combined) {
    const dest = uniquePath(opts.outDir, title, combined.container);
    console.log(
      `Video: ${combined.qualityLabel ?? 'best'} (${combined.container}) with audio — ${info.videoDetails.title}`,
    );
    await downloadStream(yt, info, combined, dest, 'video', stop?.signal);
    console.log(`Saved: ${dest}`);
    return;
  }

  if (!ffmpeg) {
    console.error(
      'This video has no combined video+audio stream, and ffmpeg is not installed to merge the separate streams.',
    );
    console.error('Install ffmpeg, or use --audio for audio only.');
    process.exit(1);
  }
  let video: VideoFormat | undefined;
  let audio: VideoFormat | undefined;
  if (maxBytes !== undefined) {
    const pair = pickVideoAudioPair(info.formats, opts.quality, maxBytes);
    if (pair) {
      video = pair.video;
      audio = pair.audio;
    }
  } else {
    video = pickVideoOnlyFormat(info.formats, opts.quality);
    audio = pickAudioFormat(info.formats);
  }
  if (!video || !audio) {
    if (maxBytes !== undefined) {
      const smallest = smallestVideoSize(info.formats);
      console.error(
        `Nothing fits within --max-size ${opts.maxSizeMB} MB.` +
          (smallest !== undefined ? ` Smallest video+audio option is about ${formatSize(smallest)}.` : '') +
          ' Try a lower --quality, --audio, or a bigger --max-size.',
      );
    } else {
      console.error('Could not find usable video or audio streams for this video.');
    }
    process.exit(1);
  }
  const tmpVideo = path.join(opts.outDir, `.tmp-video.${video.container}`);
  const tmpAudio = path.join(opts.outDir, `.tmp-audio.${audio.container}`);
  const dest = uniquePath(opts.outDir, title, 'mp4');
  console.log(`Video: ${video.qualityLabel ?? 'best'} (${video.container}) + audio — ${info.videoDetails.title}`);
  // Captured in parallel: a live stream's video and audio must share the same
  // time window (with --duration, a sequential download would starve the second stream).
  await Promise.all([
    downloadStream(yt, info, video, tmpVideo, 'video', stop?.signal),
    downloadStream(yt, info, audio, tmpAudio, 'audio', stop?.signal),
  ]);
  console.log('Merging video + audio with ffmpeg…');
  await runFfmpeg([
    '-y',
    '-i',
    tmpVideo,
    '-i',
    tmpAudio,
    '-c',
    'copy',
    '-movflags',
    '+faststart',
    dest,
  ]);
  rmSync(tmpVideo, { force: true });
  rmSync(tmpAudio, { force: true });
  console.log(`Saved: ${dest}`);
}

main().catch((err) => {
  console.error(`Failed: ${(err as Error).message}`);
  process.exit(1);
});
