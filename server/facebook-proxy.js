import { directFacebookUrl, facebookPostUrl, resolveFacebookUrl } from './lib/facebook-url.js';
import { facebookGate, createMetadataCache, upstreamError, } from './lib/facebook-reliability.js';
import { enrich, metadata, whisperHealth, transcriptionQueue } from './lib/details.js';
import express from 'express';
import { YtDlp, helpers } from 'ytdlp-nodejs';
import { tmpdir, homedir } from 'os';
import { join, dirname, delimiter } from 'path';
import { readFile, unlink, readdir, stat } from 'fs/promises';
import { existsSync, readFileSync, statSync } from 'fs';
import { spawn, spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Optional .env in the project root (ignored by git). Real environment variables win.
try {
  const envFile = join(__dirname, '..', '.env');
  if (existsSync(envFile) && typeof process.loadEnvFile === 'function') process.loadEnvFile(envFile);
} catch (e) {
  console.warn('[fb-proxy] Could not read .env:', e?.code || 'parse error');
}

/**
 * Outbound proxy for yt-dlp. Set YTDLP_PROXY to a full proxy URL, for example
 * http://USERNAME:PASSWORD@p.webshare.io:80 (see .env.example). yt-dlp reads the
 * standard proxy variables, so the value is passed to it through the environment
 * and never appears in process arguments, logs, or API responses.
 * An existing HTTP_PROXY / HTTPS_PROXY is left alone when YTDLP_PROXY is not set.
 */
function applyOutboundProxy() {
  const raw = process.env.YTDLP_PROXY?.trim();
  if (raw) {
    let ok = false;
    try { ok = /^(https?|socks4a?|socks5h?):$/u.test(new URL(raw).protocol); } catch { /* invalid */ }
    if (!ok) {
      console.error('[fb-proxy] YTDLP_PROXY is not a valid proxy URL (expected http://user:pass@host:port). Proxy NOT applied.');
      return false;
    }
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) process.env[key] = raw;
    return true;
  }
  return Boolean(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy);
}
const PROXY_CONFIGURED = applyOutboundProxy();
const DIST_DIR = join(__dirname, '..', 'dist');

/**
 * Always read from disk (not module-load cache) so /api/health matches the
 * current package.json after edits, and production can use dist/build-version.json
 * when package.json is not shipped.
 */
function readAppVersionFromDisk() {
  const pkgPath = join(__dirname, '..', 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const v = JSON.parse(readFileSync(pkgPath, 'utf8')).version;
      if (typeof v === 'string' && v) return v;
    } catch {
      /* fall through */
    }
  }
  const builtPath = join(DIST_DIR, 'build-version.json');
  if (existsSync(builtPath)) {
    try {
      const v = JSON.parse(readFileSync(builtPath, 'utf8')).version;
      if (typeof v === 'string' && v) return v;
    } catch {
      /* fall through */
    }
  }
  return 'unknown';
}
const IS_PROD = existsSync(join(DIST_DIR, 'index.html'));
const PORT = parseInt(process.env.PORT, 10) || (IS_PROD ? 3010 : 3011);
/** Bind address; use 0.0.0.0 in Docker. Default 127.0.0.1 for host-only prod. */
const LISTEN_HOST = process.env.LISTEN_HOST?.trim() || '127.0.0.1';

const FFMPEG_BIN = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
const FFPROBE_BIN = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
const STDERR_CAP = 20000;
const READY_JOB_TTL_MS = Math.max(
  60_000,
  parseInt(process.env.READY_JOB_TTL_MS || String(15 * 60_000), 10),
);

/** Max simultaneous yt-dlp downloads on this server (queue the rest). */
const MAX_CONCURRENT_YTDLP_JOBS = Math.max(1, parseInt(process.env.MAX_CONCURRENT_YTDLP_JOBS || '2', 10));

/** ytdlp-nodejs mergevideo `quality` values (see ytdlp-nodejs format builder). */
const ALLOWED_MERGE_QUALITIES = new Set([
  '2160p',
  '1440p',
  '1080p',
  '720p',
  '480p',
  '360p',
  '240p',
  '144p',
  'highest',
  'lowest',
]);

/** Ordered tiers: smallest height first for ceil-to-tier lookup. */
const FORMAT_MERGE_TIERS = [
  { h: 144, key: '144p', label: '144p' },
  { h: 240, key: '240p', label: '240p' },
  { h: 360, key: '360p', label: '360p' },
  { h: 480, key: '480p', label: 'SD (480p)' },
  { h: 720, key: '720p', label: 'HD (720p)' },
  { h: 1080, key: '1080p', label: 'Full HD (1080p)' },
  { h: 1440, key: '1440p', label: '1440p' },
  { h: 2160, key: '2160p', label: '4K (2160p)' },
];

/**
 * yt-dlp `-f` for video+audio: prefer separate streams, else fall back to progressive (`/b`).
 * Mirrors ytdlp-nodejs mergevideo height caps with a robust fallback (PO-token / limited formats).
 */
const MERGE_QUALITY_TO_FORMAT_STRING = {
  '2160p': 'bv*[height<=2160]+ba/bv*[height<=2160]/b',
  '1440p': 'bv*[height<=1440]+ba/bv*[height<=1440]/b',
  '1080p': 'bv*[height<=1080]+ba/bv*[height<=1080]/b',
  '720p': 'bv*[height<=720]+ba/bv*[height<=720]/b',
  '480p': 'bv*[height<=480]+ba/bv*[height<=480]/b',
  '360p': 'bv*[height<=360]+ba/bv*[height<=360]/b',
  '240p': 'bv*[height<=240]+ba/bv*[height<=240]/b',
  '144p': 'bv*[height<=144]+ba/bv*[height<=144]/b',
  highest: 'bv*+ba/b',
  lowest: 'wv*+wa/wv*+ba/w/b',
};

const facebookExtractorArgs = ['--ignore-config', '--use-extractors', 'facebook$'];

function ytdlpOptionalForceIpv4Args() {
  if (process.env.YTDLP_FORCE_IPV4 === '1' || process.env.YTDLP_FORCE_IPV4 === 'true') {
    return ['--force-ipv4'];
  }
  return [];
}

function spawnEnvForYtDlp() {
  const env = { ...process.env };
  if (!env.HOME && process.platform !== 'win32') {
    try {
      env.HOME = homedir();
    } catch {
      /* ignore */
    }
  }
  return env;
}

/**
 * Fetch metadata with a **minimal** yt-dlp argv (no ytdlp-nodejs `--print` / progress
 * hooks). Those extras can return exit 1 while stderr has no `ERROR:` line, which
 * ytdlp-nodejs surfaces as "Unknown yt-dlp error".
 *
 * @param {string} url
 * @param {{ value: string }} stderrAcc
 */
const cachedFacebookInfo = createMetadataCache(url => facebookGate(() => extractFacebookDumpJson(url)));
async function fetchFacebookDumpJson(url) {
  const info = await cachedFacebookInfo(url);
  if (info._type === 'playlist' || !Array.isArray(info.formats) || !info.formats.length) {
    throw Object.assign(new Error('This link does not resolve to one playable video. Paste the direct video or Reel link.'), { status: 422 });
  }
  if (info.is_live) throw Object.assign(new Error('Try again after the Facebook live video has ended.'), { status: 422 });
  return info;
}
async function extractFacebookDumpJson(url) {
  const stderrAcc = { value: '' };
  const bin = resolveYtdlpBinaryPath();
  if (!bin) {
    throw new Error(
      'yt-dlp binary not found. Install yt-dlp or set YTDLP_BINARY to a working executable (e.g. from `brew install yt-dlp`).',
    );
  }

  const args = [
    '-J',
    '--no-playlist', '--socket-timeout', '20', '--retries', '1', '--extractor-retries', '1', '--sleep-requests', '0.75', '--retry-sleep', 'http:5',
    ...facebookExtractorArgs,
    ...ytdlpOptionalForceIpv4Args(),
  ];
  if (verifiedFfmpegDir) {
    args.push('--ffmpeg-location', verifiedFfmpegDir);
  }
  args.push(url);

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env: spawnEnvForYtDlp() });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(upstreamError('timeout')); }, 90000);
    let stdout = '';
    let stdoutTail = '';
    child.stdout?.on('data', (d) => {
      const chunk = d.toString();
      stdout += chunk;
      stdoutTail = appendCap(stdoutTail + chunk, STDERR_CAP);
    });
    child.stderr?.on('data', (d) => {
      const chunk = d.toString();
      stderrAcc.value = appendCap(stderrAcc.value + chunk, STDERR_CAP);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Could not start yt-dlp (${e.code || e.message}). If the project lives on an external volume, move it to your home folder or set YTDLP_BINARY to a local yt-dlp binary.`,
        ),
      );
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && code !== null) {
        const stdoutHint = stripAnsi(stdoutTail).replace(/\s+/gu, ' ').trim();
        const hint =
          extractLastYtDlpErrorLine(stderrAcc.value) ||
          (stdoutHint.length > 0 ? appendCap(stdoutHint, 900) : '') ||
          stripAnsi(stderrAcc.value).replace(/\s+/gu, ' ').trim().slice(-900) ||
          '(no stderr captured; try YTDLP_BINARY or run: yt-dlp -J --no-playlist "YOUR_URL")';
        reject(upstreamError(hint));
        return;
      }
      const out = stdout.trim();
      if (!out) {
        reject(new Error('yt-dlp returned empty JSON (check network and yt-dlp version)'));
        return;
      }
      try {
        resolve(JSON.parse(out));
      } catch {
        const i = out.indexOf('{');
        const j = out.lastIndexOf('}');
        if (i !== -1 && j > i) {
          try {
            resolve(JSON.parse(out.slice(i, j + 1)));
            return;
          } catch {
            /* fall through */
          }
        }
        reject(
          upstreamError('Invalid extractor response'),
        );
      }
    });
  });
}

/** yt-dlp writes `.f123` / `.f251` fragment filenames when mux is skipped or incomplete. */
const YTDLP_FORMAT_FRAGMENT_RE = /\.f[0-9]+/i;

function expectedExtForJobFormat(format) {
  if (format === 'mp4') return 'mp4';
  if (format === 'webm') return 'webm';
  if (format === 'm4a') return 'm4a';
  return 'mp3';
}

/**
 * Prefer the real merged / final file (`prefix.mp4`), not the newest fragment (often tiny `.f251.webm`).
 * @param {string} prefix e.g. mefbdl-abc12ef0
 * @param {string} preferredExt mp4 | webm | mp3 | m4a
 * @returns {Promise<{ path: string, name: string } | null>}
 */
async function pickNewestJobOutput(prefix, preferredExt) {
  const dir = tmpdir();
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const candidates = [];
  for (const f of names) {
    if (!f.startsWith(prefix)) continue;
    if (f.endsWith('.part') || f.endsWith('.ytdl') || f.endsWith('.temp')) continue;
    const p = join(dir, f);
    try {
      const st = await stat(p);
      if (st.isFile()) {
        candidates.push({ path: p, name: f, mtime: st.mtimeMs, size: st.size });
      }
    } catch {
      /* skip */
    }
  }
  if (candidates.length === 0) return null;

  const exactName = `${prefix}.${preferredExt}`;
  const exact = candidates.find((c) => c.name === exactName && c.size >= 1000);
  if (exact) return { path: exact.path, name: exact.name };

  if (preferredExt === 'webm') {
    const mkv = candidates.find((c) => c.name === `${prefix}.mkv` && c.size >= 1000);
    if (mkv) return { path: mkv.path, name: mkv.name };
  }

  const isMergedVideo = preferredExt === 'mp4' || preferredExt === 'webm';
  if (isMergedVideo) {
    const frags = candidates.filter((c) => YTDLP_FORMAT_FRAGMENT_RE.test(c.name));
    if (frags.length >= 1) {
      return null;
    }
  }

  const extOk = candidates.filter((c) => {
    const ext = (c.name.split('.').pop() || '').toLowerCase();
    if (ext !== preferredExt) return false;
    if (YTDLP_FORMAT_FRAGMENT_RE.test(c.name)) return false;
    return c.size >= 1000;
  });
  if (extOk.length > 0) {
    extOk.sort((a, b) => b.mtime - a.mtime);
    return { path: extOk[0].path, name: extOk[0].name };
  }

  candidates.sort((a, b) => b.mtime - a.mtime);
  const best = candidates[0];
  return best.size >= 1000 ? { path: best.path, name: best.name } : null;
}

/** @type {YtDlp | undefined} */
let ytdlp;
/** @type {string | undefined} */
let verifiedFfmpegDir;
/** @type {{ ok: boolean, dir: string | null, detail: string }} */
let ffmpegHealth = { ok: false, dir: null, detail: 'not initialized' };
/** Filled after startup `yt-dlp --version` (for /api/health). */
let ytdlpVersionLine = '';

/**
 * Prefer `YTDLP_BINARY` when set.
 * On macOS/Linux, prefer a system `yt-dlp` (e.g. Homebrew) before the bundled binary —
 * bundled bins on network volumes or under Gatekeeper often fail while `/opt/homebrew/bin/yt-dlp` works.
 * Set `YTDLP_PREFER_BUNDLED=1` to skip system paths and use the package binary first.
 */
function resolveYtdlpBinaryPath() {
  const envBin = process.env.YTDLP_BINARY?.trim();
  if (envBin && existsSync(envBin)) return envBin;

  const preferBundled =
    process.env.YTDLP_PREFER_BUNDLED === '1' || process.env.YTDLP_PREFER_BUNDLED === 'true';

  if (!preferBundled) {
    if (process.platform === 'darwin') {
      for (const p of ['/opt/homebrew/bin/yt-dlp', '/usr/local/bin/yt-dlp']) {
        if (existsSync(p)) return p;
      }
    }
    if (process.platform === 'linux') {
      for (const p of ['/usr/bin/yt-dlp', '/usr/local/bin/yt-dlp']) {
        if (existsSync(p)) return p;
      }
    }
  }

  if (ytdlp?.binaryPath && existsSync(ytdlp.binaryPath)) return ytdlp.binaryPath;
  const found = helpers.findYtdlpBinary();
  return found && existsSync(found) ? found : undefined;
}

/** LaunchAgents and GUI-spawned Node often get PATH without Homebrew; yt-dlp inherits that. */
function prependCommonBinDirsToPath() {
  const dirs = ['/opt/homebrew/bin', '/usr/local/bin'];
  let pathEnv = process.env.PATH ?? '';
  const seen = new Set(pathEnv.split(delimiter).filter(Boolean));
  for (const d of dirs) {
    if (existsSync(d) && !seen.has(d)) {
      pathEnv = `${d}${delimiter}${pathEnv}`;
      seen.add(d);
    }
  }
  process.env.PATH = pathEnv;
}

function whichExecutable(name) {
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  try {
    const r = spawnSync(cmd, [name], { encoding: 'utf8' });
    if (r.status !== 0 || !r.stdout) return undefined;
    const line = r.stdout.trim().split(/\r?\n/)[0]?.trim();
    return line && existsSync(line) ? line : undefined;
  } catch {
    return undefined;
  }
}

/** Path to the ffmpeg binary (file). yt-dlp also needs ffprobe in the same directory. */
function resolveFfmpegBinary() {
  const explicit = process.env.FFMPEG_PATH?.trim();
  if (explicit && existsSync(explicit)) {
    try {
      if (statSync(explicit).isFile()) return explicit;
    } catch {
      return undefined;
    }
  }

  const location = process.env.FFMPEG_LOCATION?.trim();
  if (location) {
    const inDir = join(location, 'ffmpeg');
    if (existsSync(inDir)) return inDir;
    try {
      if (existsSync(location) && statSync(location).isFile()) return location;
    } catch {
      /* ignore */
    }
  }

  const candidates = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }

  return whichExecutable('ffmpeg');
}

function ffmpegPairOnDisk(dir) {
  if (!dir || !existsSync(dir)) return false;
  return existsSync(join(dir, FFMPEG_BIN)) && existsSync(join(dir, FFPROBE_BIN));
}

function verifyFfmpegPair(dir) {
  if (!dir || !existsSync(dir)) return false;
  const ff = join(dir, FFMPEG_BIN);
  const fp = join(dir, FFPROBE_BIN);
  if (!existsSync(ff) || !existsSync(fp)) return false;
  const r1 = spawnSync(ff, ['-hide_banner', '-version'], { encoding: 'utf8' });
  const r2 = spawnSync(fp, ['-hide_banner', '-version'], { encoding: 'utf8' });
  return r1.status === 0 && r2.status === 0;
}

function appendCap(s, max) {
  if (s.length <= max) return s;
  return s.slice(-max);
}

async function ensureFfmpegAndCreateYtDlp() {
  prependCommonBinDirsToPath();

  const bin = resolveFfmpegBinary();
  const candidateDir = bin ? dirname(bin) : undefined;
  let dir;
  let detail;

  if (candidateDir && verifyFfmpegPair(candidateDir)) {
    dir = candidateDir;
    detail = `system (${dir})`;
  } else if (candidateDir && ffmpegPairOnDisk(candidateDir)) {
    console.warn(
      `[fb-proxy] system ffmpeg/ffprobe in ${candidateDir} failed -version check; still using path for yt-dlp`,
    );
    dir = candidateDir;
    detail = `system (${dir}, verify skipped)`;
  } else {
    const reason = candidateDir ? `verify failed for ${candidateDir}` : 'no system ffmpeg on known paths';
    console.log(`[fb-proxy] ${reason}; downloading bundled ffmpeg via ytdlp-nodejs…`);
    try {
      await helpers.downloadFFmpeg();
    } catch (e) {
      console.error('[fb-proxy] helpers.downloadFFmpeg failed:', e?.message || e);
    }
    const bundled = helpers.findFFmpegBinary();
    const bundledDir = bundled ? dirname(bundled) : undefined;
    if (bundledDir && verifyFfmpegPair(bundledDir)) {
      dir = bundledDir;
      detail = `bundled (${dir})`;
    } else if (bundledDir && ffmpegPairOnDisk(bundledDir)) {
      console.warn(
        `[fb-proxy] bundled ffmpeg in ${bundledDir} failed -version check; still using for yt-dlp (postprocess needs this)`,
      );
      dir = bundledDir;
      detail = `bundled (${dir}, verify skipped)`;
    } else {
      dir = undefined;
      detail = `${reason}; bundled path ${bundledDir || 'none'} also not usable`;
      console.error(`[fb-proxy] ${detail}`);
    }
  }

  verifiedFfmpegDir = dir;
  const binaryPath = resolveYtdlpBinaryPath();
  if (binaryPath) ytdlp = new YtDlp({ binaryPath, ffmpegPath: dir });
  ffmpegHealth = { ok: !!dir, dir: dir ?? null, detail };

  if (dir) {
    console.log(`[fb-proxy] FFmpeg OK — ${detail}`);
  }

  const ytPath = resolveYtdlpBinaryPath();
  if (ytPath) {
    const vr = spawnSync(ytPath, ['--version'], { encoding: 'utf8', env: spawnEnvForYtDlp() });
    if (vr.status !== 0) {
      console.error(
        '[fb-proxy] yt-dlp --version failed (exit',
        vr.status,
        '). stderr:',
        (vr.stderr || '').trim() || '(empty)',
      );
    } else {
      ytdlpVersionLine = (vr.stdout || '').trim().split(/\r?\n/)[0] || '';
      console.log(`[fb-proxy] yt-dlp binary OK — ${ytPath}`);
      console.log(`[fb-proxy] ${ytdlpVersionLine}`);
    }
  } else {
    console.error('[fb-proxy] No yt-dlp binary found. Set YTDLP_BINARY or reinstall dependencies.');
  }
}

const app = express();

app.use(express.json());

/**
 * @typedef {object} JobRecord
 * @property {string} status
 * @property {number} pct
 * @property {string | null} error
 * @property {string | null} filePath
 * @property {string | null} title
 * @property {string | null} dispositionName
 * @property {number} fileSize
 * @property {boolean} progressIndeterminate
 * @property {string} videoId
 * @property {string} format
 * @property {string} audioQuality
 * @property {string} mergeQuality
 */

/** @type {Map<string, JobRecord>} */
const jobs = new Map();
// Reuse a just-found video's metadata for fast Details only collection.


async function removeJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;
  if (job.enriching || job.transfers > 0) { job.cleanupRequested = true; return; }
  jobs.delete(jobId);
  const files = await readdir(tmpdir()).catch(() => []);
  for (const name of files) { if (name.startsWith(`mefbdl-${jobId}.` ) || name.startsWith(`mefbdl-${jobId}-`)) await unlink(join(tmpdir(), name)).catch(() => {}); }
  if (job.filePath) await unlink(job.filePath).catch(() => {});
}

function scheduleReadyJobCleanup(jobId) {
  clearTimeout(jobs.get(jobId)?.cleanupTimer);
  const timer = setTimeout(() => {
    removeJob(jobId).catch(() => {});
  }, READY_JOB_TTL_MS);
  if (jobs.has(jobId)) jobs.get(jobId).cleanupTimer = timer;
  timer.unref?.();
}

/** FIFO of job ids waiting for a yt-dlp slot. */
const jobWaitQueue = [];
let activeYtdlpJobs = 0;

function ceilToMergeTier(height) {
  if (!Number.isFinite(height) || height < 1) return null;
  if (height > 2160) return FORMAT_MERGE_TIERS[FORMAT_MERGE_TIERS.length - 1];
  for (const tier of FORMAT_MERGE_TIERS) {
    if (height <= tier.h) return tier;
  }
  return FORMAT_MERGE_TIERS[FORMAT_MERGE_TIERS.length - 1];
}

/**
 * @param {unknown} formats
 * @returns {{ mergeQuality: string, label: string, height: number }[]}
 */
function extractAvailableVideoQualities(formats) {
  if (!Array.isArray(formats)) {
    return [{ mergeQuality: 'highest', label: 'Best available', height: 0 }];
  }
  const heights = new Set();
  for (const f of formats) {
    const vc = f.vcodec;
    if (!vc || vc === 'none') continue;
    const fh = Number(f.height);
    if (Number.isFinite(fh) && fh > 0) heights.add(fh);
  }
  if (heights.size === 0) {
    return [{ mergeQuality: 'highest', label: 'Best available', height: 0 }];
  }
  const sorted = [...heights].sort((a, b) => b - a);
  const seen = new Set();
  const out = [];
  for (const rawH of sorted) {
    const tier = ceilToMergeTier(rawH);
    if (!tier || seen.has(tier.key)) continue;
    seen.add(tier.key);
    out.push({ mergeQuality: tier.key, label: tier.label, height: tier.h });
  }
  return out.length > 0 ? out : [{ mergeQuality: 'highest', label: 'Best available', height: 0 }];
}

function sanitizeMergeQuality(raw, format) {
  if (format !== 'mp4' && format !== 'webm') return 'highest';
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (s && ALLOWED_MERGE_QUALITIES.has(s)) return s;
  return 'highest';
}

function pumpServerQueue() {
  while (activeYtdlpJobs < MAX_CONCURRENT_YTDLP_JOBS && jobWaitQueue.length > 0) {
    const id = jobWaitQueue.shift();
    const job = jobs.get(id);
    if (!job) continue;
    activeYtdlpJobs += 1;
    runDownloadJob(id).finally(() => {
      activeYtdlpJobs -= 1;
      pumpServerQueue();
    });
  }
}

function scheduleServerJob(jobId) {
  jobWaitQueue.push(jobId);
  pumpServerQueue();
}

function jobQueuePosition(jobId) {
  const i = jobWaitQueue.indexOf(jobId);
  return i === -1 ? 0 : i + 1;
}

async function findFacebookVideo(sourceUrl) {
  try {
    return { sourceUrl, info: await fetchFacebookDumpJson(sourceUrl) };
  } catch (error) {
    const publicPost = facebookPostUrl(sourceUrl);
    if (error.status !== 422 || !publicPost) throw error;
    try {
      return { sourceUrl: publicPost, info: await fetchFacebookDumpJson(publicPost) };
    } catch (fallbackError) {
      if (fallbackError.status === 422) throw error;
      throw fallbackError;
    }
  }
}

app.post('/api/facebook/info', async (req, res) => {
  if (!req.is('application/json')) return res.status(415).json({ error: 'Send a JSON request.' });
  try {
    const resolved = directFacebookUrl(req.body?.url) || await facebookGate(() => resolveFacebookUrl(req.body?.url));
    if (!resolved) {
      return res.status(400).json({ error: 'Paste a public Facebook video, Reel, or a share link that opens one without signing in.' });
    }
    const { sourceUrl, info } = await findFacebookVideo(resolved);
    return res.json({
      videoId: String(info.id),
      sourceUrl,
      title: info.title || String(info.id),
      duration: info.duration || 0,
      channelName: info.channel || info.uploader || '',
      thumbnailUrl: info.thumbnail || '',
      description: typeof info.description === 'string' && info.description.trim() ? info.description : null,
      availableVideoQualities: extractAvailableVideoQualities(info.formats),
    });
  } catch (error) {
    const failure = error.status ? error : upstreamError(error.message);
    if (failure.retryAfter) res.setHeader('Retry-After', String(failure.retryAfter));
    return res.status(failure.status).json({ error: failure.message });
  }
});

/** Legacy audio / fallback merge mapping when client sends abstract `quality` only. */
const LEGACY_MERGE_FROM_QUALITY = {
  best: 'highest',
  high: '720p',
  medium: '480p',
  low: '360p',
};

function buildDownloadOpts(format, audioQuality, mergeQuality, outBase) {
  const downloadOpts = {
    output: `${outBase}.%(ext)s`,
    noPlaylist: true,
    progressTemplate: helpers.PROGRESS_STRING,
    newline: true,
  };

  if (verifiedFfmpegDir) {
    downloadOpts.ffmpegLocation = verifiedFfmpegDir;
  }

  if (format === 'mp3') {
    downloadOpts.format = 'bestaudio[ext=m4a]/bestaudio/best';
    downloadOpts.extractAudio = true;
    downloadOpts.audioFormat = 'mp3';
    downloadOpts.audioQuality =
      audioQuality === 'best'
        ? '0'
        : audioQuality === 'high'
          ? '2'
          : audioQuality === 'medium'
            ? '5'
            : '9';
  } else if (format === 'm4a') {
    downloadOpts.format = 'bestaudio[ext=m4a]/bestaudio/best';
    downloadOpts.extractAudio = true;
    downloadOpts.audioFormat = 'm4a';
  } else if (format === 'mp4') {
    const mq = ALLOWED_MERGE_QUALITIES.has(mergeQuality) ? mergeQuality : 'highest';
    downloadOpts.format =
      MERGE_QUALITY_TO_FORMAT_STRING[mq] || MERGE_QUALITY_TO_FORMAT_STRING.highest;
    downloadOpts.mergeOutputFormat = 'mp4';
  } else if (format === 'webm') {
    const mq = ALLOWED_MERGE_QUALITIES.has(mergeQuality) ? mergeQuality : 'highest';
    downloadOpts.format =
      MERGE_QUALITY_TO_FORMAT_STRING[mq] || MERGE_QUALITY_TO_FORMAT_STRING.highest;
    downloadOpts.mergeOutputFormat = 'mkv';
  } else {
    downloadOpts.format = 'bestaudio[ext=m4a]/bestaudio/best';
    downloadOpts.extractAudio = true;
    downloadOpts.audioFormat = 'mp3';
  }

  const extraCli = ['--socket-timeout','20','--sleep-requests','0.75','--retry-sleep','http:5',...facebookExtractorArgs, ...ytdlpOptionalForceIpv4Args()];
  if (format === 'webm') {
    extraCli.push('--recode-video', 'webm', '--postprocessor-args',
      'VideoConvertor+ffmpeg_o:-c:v libvpx-vp9 -deadline realtime -cpu-used 6 -threads 2 -c:a libopus');
  }
  if (format === 'mp4') extraCli.push('--format-sort', 'res,vcodec:h264', '--remux-video', 'mp4');
  if (extraCli.length > 0) {
    downloadOpts.additionalOptions = extraCli;
  }

  return downloadOpts;
}

/** @returns {{ pct: number, indeterminate: false } | { indeterminate: true } | null} */
function progressToPctResult(p) {
  if (p.status !== 'downloading') return null;

  let pct = p.percentage;
  if (typeof pct !== 'number' || Number.isNaN(pct)) {
    const raw = p.percentage_str?.replace(/%/g, '').trim();
    if (raw) pct = parseFloat(raw);
  }
  if (typeof pct === 'number' && !Number.isNaN(pct)) {
    return { pct: Math.min(99, Math.round(pct)), indeterminate: false };
  }

  if (p.total && p.downloaded != null && p.total > 0) {
    return {
      pct: Math.min(99, Math.round((p.downloaded / p.total) * 100)),
      indeterminate: false,
    };
  }

  if (p.downloaded != null && p.downloaded > 0) {
    return { indeterminate: true };
  }

  return null;
}

function applyRawProgressLine(jobId, line) {
  const prefix = '~ytdlp-progress-';
  const i = line.indexOf(prefix);
  if (i === -1) return;
  const raw = line.slice(i + prefix.length).trim();
  try {
    const t = JSON.parse(raw);
    const fc = Number(t.fragment_count);
    const fi = Number(t.fragment_index);
    const j = jobs.get(jobId);
    if (!j) return;
    if (Number.isFinite(fc) && fc > 0 && Number.isFinite(fi) && fi >= 0) {
      j.progressIndeterminate = false;
      j.pct = Math.min(99, Math.round((100 * fi) / fc));
    }
  } catch {
    /* ignore malformed JSON */
  }
}

function applyParsedProgress(jobId, p) {
  const j = jobs.get(jobId);
  if (!j) return;
  const r = progressToPctResult(p);
  if (r === null) return;
  if (r.indeterminate) {
    j.progressIndeterminate = true;
    return;
  }
  j.progressIndeterminate = false;
  j.pct = r.pct;
}

function stripAnsi(stderr) {
  if (!stderr || typeof stderr !== 'string') return '';
  return stderr.replace(/\u001b\[[0-9;]*m/g, '');
}

function extractLastYtDlpErrorLine(stderr) {
  if (!stderr || typeof stderr !== 'string') return '';
  const text = stripAnsi(stderr);
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.startsWith('ERROR:')) return line.replace(/^ERROR:\s*/u, '').trim();
  }

  const hintRe =
    /sign in to confirm|video unavailable|private video|unable to extract|unsupported url|http error\s*\d|this video is|not available|age-restricted|login required|bot|po.?token|requires premium|live event has ended|no video formats found|won'?t be merged|ffmpeg|ffprobe|not found|permission denied|traceback|fatal|errno|certificate|ssl|tls|operation not permitted|bad cpu|cannot execute|killed|signal|javascript runtime|js runtime/i;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (/~ytdlp-progress-/.test(line)) continue;
    if (hintRe.test(line)) return line.length > 450 ? `${line.slice(0, 447)}…` : line;
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (/~ytdlp-progress-/.test(line) || /^\[download\]\s/i.test(line)) continue;
    if (line.length >= 10) return line.length > 450 ? `${line.slice(0, 447)}…` : line;
  }
  return '';
}

async function runDownloadJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;

  const { format, audioQuality, mergeQuality } = job;
  const jobPrefix = `mefbdl-${jobId}`;
  const url = job.sourceUrl;

  const stderrAcc = { value: '' };
  let lineCarry = '';

  const feedProgressLines = (chunk, alsoAppendStderr) => {
    if (alsoAppendStderr) {
      stderrAcc.value = appendCap(stderrAcc.value + chunk, STDERR_CAP);
    }
    lineCarry += chunk;
    const parts = lineCarry.split(/\r?\n/);
    lineCarry = parts.pop() ?? '';
    for (const line of parts) {
      applyRawProgressLine(jobId, line);
    }
  };

  try {
    job.status = 'downloading';
    job.pct = 0;
    job.progressIndeterminate = false;

    const info = await fetchFacebookDumpJson(url);
    job.videoId = String(info.id);
    job.info = info;
    if (job.includeDetails) { job.details = { stage: 'waiting-for-media', metadata: metadata(info, job), transcript: null, error: null }; job.detailsRevision++; }
    if (format === 'details') {
      job.progressIndeterminate = true;
      await startEnrichment(jobId);
      job.status = job.details.stage === 'error' ? 'error' : 'ready';
      job.error = job.details.error;
      job.progressIndeterminate = false;
      job.pct = job.status === 'ready' ? 100 : 0;
      return;
    }
    const title = (info.title || job.videoId).replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 120) || `facebook-${job.videoId}`;

    let effectiveMerge = mergeQuality;
    if (format === 'mp4' || format === 'webm') {
      const listed = extractAvailableVideoQualities(info.formats).map((q) => q.mergeQuality);
      if (!listed.includes(effectiveMerge)) {
        effectiveMerge = listed[0] || 'highest';
      }
    }

    if (!ytdlp) throw new Error('yt-dlp is not installed.');
    const opts = buildDownloadOpts(format, audioQuality, effectiveMerge, join(tmpdir(), jobPrefix));
    const download = ytdlp.download(url, opts);
    download.on('progress', progress => applyParsedProgress(jobId, progress));
    download.on('stderr', data => feedProgressLines(data, true));
    download.on('stdout', data => feedProgressLines(data, false));
    await download.run();
    const prefix = jobPrefix;
    const wantExt = expectedExtForJobFormat(format);
    const picked = await pickNewestJobOutput(prefix, wantExt);
    if (!picked) {
      if (format === 'mp4' || format === 'webm') {
        throw new Error(
          'No merged video file was produced (only separate video/audio fragments, or FFmpeg did not mux). Ensure FFmpeg works (see /api/health) and check yt-dlp stderr below.',
        );
      }
      throw new Error('Download produced no output file');
    }

    const finalPath = picked.path;
    const match = picked.name;
    const fileStat = await stat(finalPath);
    if (fileStat.size < 1000) throw new Error('Downloaded file is too small');

    const ext = (match.split('.').pop() || format).toLowerCase();

    if (format === 'mp4' && ext !== 'mp4') {
      await unlink(finalPath).catch(() => {});
      throw new Error(
        `Expected an MP4 video but got .${ext}. Ensure ffmpeg is installed (required to merge video+audio). Try WebM or M4A for audio only.`,
      );
    }
    if (format === 'webm' && ext !== 'webm') {
      await unlink(finalPath).catch(() => {});
      throw new Error(
        `Expected a WebM video but got .${ext}. Try MP4 or another quality.`,
      );
    }

    job.filePath = finalPath;
    job.title = title;
    job.dispositionName = `${title}.${ext}`;
    job.fileSize = fileStat.size;
    job.pct = 100;
    job.progressIndeterminate = false;
    job.status = 'ready';
    if (job.details.metadata) job.details.metadata.fileSize = job.fileSize;
    if (job.includeDetails) startEnrichment(jobId);
    else scheduleReadyJobCleanup(jobId);
  } catch (err) {
    console.error('Facebook job failed:', jobId, err.status || 'processing error');
    job.status = 'error';
    job.error = (err.status ? err : upstreamError(extractLastYtDlpErrorLine(stderrAcc.value) || err.message)).message;
    job.pct = 0;
    job.progressIndeterminate = false;

    if (job.includeDetails) { job.details.stage = 'error'; job.details.error = format === 'details' ? 'Could not retrieve video information; collected metadata is retained.' : 'Media download failed; collected metadata is retained.'; job.detailsRevision++; }
    scheduleReadyJobCleanup(jobId);
    const dir = tmpdir();
    const files = await readdir(dir).catch(() => []);
    for (const f of files) {
      if (f.startsWith(jobPrefix)) unlink(join(dir, f)).catch(() => {});
    }
  }
}

function startEnrichment(jobId) {
  const job = jobs.get(jobId);
  if (!job || job.enriching) return;
  clearTimeout(job.cleanupTimer);
  job.enriching = true;
  const args = [...facebookExtractorArgs, ...ytdlpOptionalForceIpv4Args()];
  const prefix = `mefbdl-${jobId}`;
  return enrich(job, job.info, { prepareAudio: job.format === 'details' ? async () => {
    const base = join(tmpdir(), `${prefix}-source`);
    await facebookGate(() => ytdlp.download(job.sourceUrl, buildDownloadOpts('m4a', 'low', 'highest', base)).run());
    const output = await pickNewestJobOutput(`${prefix}-source`, 'm4a');
    if (!output) throw new Error('Could not retrieve temporary audio. Metadata is retained; retry the transcript.');
    return output.path;
  } : undefined, binary: resolveYtdlpBinaryPath(), args, env: spawnEnvForYtDlp(), base: join(tmpdir(), prefix), prefix, dir: tmpdir(), ffmpeg: verifiedFfmpegDir ? join(verifiedFfmpegDir, FFMPEG_BIN) : FFMPEG_BIN, ffprobe: verifiedFfmpegDir ? join(verifiedFfmpegDir, FFPROBE_BIN) : FFPROBE_BIN })
    .catch(error => { job.details.stage = 'error'; job.details.error = error.message; job.detailsRevision++; })
    .finally(async () => {
      if (job.format === 'details') {
        const files = await readdir(tmpdir()).catch(() => []);
        for (const name of files) if (name.startsWith(`${prefix}.`) || name.startsWith(`${prefix}-`)) await unlink(join(tmpdir(), name)).catch(() => {});
      }
      job.enriching = false; scheduleReadyJobCleanup(jobId);
    });
}

app.get('/api/facebook/jobs/:jobId/details', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job expired or server restarted. Download again to retry.' });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ...job.details, revision: job.detailsRevision });
});
app.post('/api/facebook/jobs/:jobId/details/retry', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(410).json({ error: 'Job expired. Download again to retry transcription.' });
  if (!job.info) return res.status(409).json({ error: 'Video information is unavailable. Find the video and get details again.' });
  if (!job.includeDetails || (job.format !== 'details' && (!job.filePath || !existsSync(job.filePath)))) return res.status(409).json({ error: 'Retained media is unavailable. Download again to retry.' });
  if (job.details.stage === 'error') startEnrichment(req.params.jobId);
  res.json({ ok: true });
});

app.post('/api/facebook/jobs', (req, res) => {
  if (!req.is('application/json')) return res.status(415).json({ error: 'Send a JSON request.' });
  const { url, format = 'mp3', quality: audioQuality = 'best', mergeQuality: rawMerge } = req.body || {};
  if (req.body?.includeDetails !== undefined && typeof req.body.includeDetails !== 'boolean') return res.status(400).json({ error: 'includeDetails must be a boolean' });
  const transcriptMode = req.body?.transcriptMode ?? 'captions-first';
  if (!['captions-first','audio'].includes(transcriptMode)) return res.status(400).json({ error: 'Unsupported transcript source' });
  const sourceUrl = directFacebookUrl(url);
  if (!sourceUrl) return res.status(400).json({ error: 'Find a public Facebook video first.' });
  if (!['best', 'high', 'medium', 'low'].includes(audioQuality)) return res.status(400).json({ error: 'Unsupported quality' });
  if (jobWaitQueue.length >= 16) return res.status(503).json({ error: 'The download queue is full. Try again shortly.' });
  if (!['mp3', 'm4a', 'mp4', 'webm', 'details'].includes(format)) return res.status(400).json({ error: 'Unsupported format' });
  if (format !== 'details' && !ffmpegHealth.ok) {
    return res.status(503).json({
      error: `FFmpeg is not available for this server (${ffmpegHealth.detail}). Install ffmpeg (e.g. brew install ffmpeg) or ensure the app can download bundled FFmpeg on first start.`,
    });
  }

  let mergeQuality = sanitizeMergeQuality(rawMerge, format);
  if ((format === 'mp4' || format === 'webm') && (!rawMerge || !ALLOWED_MERGE_QUALITIES.has(String(rawMerge).trim()))) {
    mergeQuality = LEGACY_MERGE_FROM_QUALITY[audioQuality] || 'highest';
  }

  const jobId = randomUUID();
  jobs.set(jobId, {
    status: 'queued',
    includeDetails: format === 'details' || req.body?.includeDetails === true || transcriptMode === 'audio',
    transcriptMode,
    details: { stage: format === 'details' || req.body?.includeDetails === true || transcriptMode === 'audio' ? 'queued' : 'not-requested', metadata: null, transcript: null, error: null },
    detailsRevision: 0,
    transfers: 0,
    enriching: false,
    pct: 0,
    error: null,
    filePath: null,
    title: null,
    dispositionName: null,
    fileSize: 0,
    progressIndeterminate: false,
    sourceUrl,
    format,
    audioQuality,
    mergeQuality,
  });

  res.json({ jobId });

  scheduleServerJob(jobId);
});

app.get('/api/facebook/jobs/:jobId/status', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Unknown job' });
  }
  const queuePosition = job.status === 'queued' ? jobQueuePosition(req.params.jobId) : 0;
  res.json({
    detailsStage: job.details.stage,
    detailsRevision: job.detailsRevision,
    pct: job.pct,
    status: job.status,
    error: job.error,
    progressIndeterminate: job.progressIndeterminate,
    queuePosition,
    queueLength: jobWaitQueue.length,
    activeJobs: activeYtdlpJobs,
    maxConcurrentJobs: MAX_CONCURRENT_YTDLP_JOBS,
    fileSize: job.fileSize,
    filename: job.dispositionName,
  });
});

app.get('/api/facebook/jobs/:jobId/file', (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);
  if (!job || job.status !== 'ready' || !job.filePath) {
    return res.status(404).json({ error: 'File not ready or already downloaded' });
  }

  const name = (job.dispositionName || 'download.bin').replace(/"/g, '');
  job.transfers++;
  let released = false;
  const release = () => { if (released) return; released = true; job.transfers--; if (job.cleanupRequested) removeJob(jobId).catch(() => {}); };
  res.on('close', release);
  res.download(job.filePath, name, (err) => {
    release();
    if (!err) return;
    console.error('File send error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  });
});

app.post('/api/facebook/jobs/:jobId/complete', async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(204).end();
  if (job.status !== 'ready') {
    return res.status(409).json({ error: 'File is not ready' });
  }
  await removeJob(req.params.jobId);
  res.json({ ok: true });
});

app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    status: 'ok',
    transcription: { ...whisperHealth(), ...transcriptionQueue() },
    activeJobs: activeYtdlpJobs,
    queuedJobs: jobWaitQueue.length,
    appVersion: readAppVersionFromDisk(),
    ffmpegOk: ffmpegHealth.ok,
    ffmpegDir: ffmpegHealth.dir,
    ffmpegDetail: ffmpegHealth.detail,
    ytdlpBinary: resolveYtdlpBinaryPath() ?? null,
    ytdlpVersion: ytdlpVersionLine || null,
    proxyConfigured: PROXY_CONFIGURED,
  });
});

if (IS_PROD) {
  app.use(
    express.static(DIST_DIR, {
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        }
      },
    }),
  );
  // Express 5 / path-to-regexp v8 rejects legacy wildcards like app.get('*', …); use middleware after static.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api')) return next();
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.sendFile(join(DIST_DIR, 'index.html'), (err) => {
      if (err) next(err);
    });
  });
}

async function main() {
  await ensureFfmpegAndCreateYtDlp();
  app.listen(PORT, LISTEN_HOST, () => {
    console.log(`[fb-proxy] App version ${readAppVersionFromDisk()}`);
    console.log(`[fb-proxy] Outbound proxy: ${PROXY_CONFIGURED ? 'configured' : 'not set (direct connection)'}`);
    console.log(`Facebook proxy running at http://${LISTEN_HOST}:${PORT}${IS_PROD ? ' (production)' : ''}`);
    if (IS_PROD) console.log(`[fb-proxy] Serving static files from ${DIST_DIR}`);
    console.log(
      `[fb-proxy] Job queue: max ${MAX_CONCURRENT_YTDLP_JOBS} concurrent yt-dlp job(s) (set MAX_CONCURRENT_YTDLP_JOBS to change)`,
    );
    console.log('[fb-proxy] Job polling: GET /api/facebook/jobs/:jobId/status (required for download progress)');
  });
}

main().catch((e) => {
  console.error('[fb-proxy] Fatal startup error:', e);
  process.exit(1);
});
