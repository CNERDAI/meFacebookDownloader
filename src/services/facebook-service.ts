import type { TranscriptMode } from '../types/details';
/**
 * Facebook download client via a local proxy server.
 *
 * A small Express server (server/facebook-proxy.js) runs alongside
 * the Vite dev server on port 3011. It uses yt-dlp to fetch
 * video/audio streams directly from Facebook.
 *
 * COMPLIANCE NOTE:
 * - Users must only download content they have the right to use
 * - User is responsible for Facebook ToS and copyright compliance
 */

import { PROXY_BASE } from '../constants';
import type { VideoInfo, DownloadFormat, DownloadQuality } from '../types';

/** Extra fields from GET .../jobs/:id/status (server queue + progress). */
export interface JobStatusExtra {
  status: string;
  queuePosition: number;
  queueLength: number;
  activeJobs: number;
  maxConcurrentJobs: number;
}

const TRANSIENT_FETCH_ATTEMPTS = 4;
const POLL_INTERVAL_MS = 750;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTransientRetry(
  input: RequestInfo | URL,
  init?: RequestInit,
  attempts = TRANSIENT_FETCH_ATTEMPTS,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(input, init);
      if (response.status < 500 || attempt === attempts) return response;
    } catch (error) {
      lastError = error;
      if (attempt === attempts) throw error;
    }
    await sleep(500 * attempt);
  }
  throw lastError instanceof Error ? lastError : new Error('Network request failed');
}

function statusExtra(status: string): JobStatusExtra {
  return {
    status,
    queuePosition: 0,
    queueLength: 0,
    activeJobs: 0,
    maxConcurrentJobs: 1,
  };
}

const FACEBOOK_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com', 'mbasic.facebook.com', 'fb.watch', 'www.fb.watch']);

export function validateFacebookUrl(value: string): string | null {
  if (!value.trim()) return 'Please enter a Facebook video URL';
  try {
    const url = new URL(value.trim());
    if (url.protocol === 'https:' && FACEBOOK_HOSTS.has(url.hostname) && !url.username && !url.password && !url.port) return null;
  } catch {
    return 'Enter a full Facebook video URL';
  }
  return 'Enter a full Facebook video URL';
}

export async function checkProxyHealth(): Promise<boolean> {
  try {
    const res = await fetch(`${PROXY_BASE}/api/health`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Whether the server has an outbound proxy set. null when the server cannot be reached. */
export async function fetchProxyConfigured(): Promise<boolean | null> {
  try {
    const res = await fetch(`${PROXY_BASE}/api/health`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const data = (await res.json()) as { proxyConfigured?: boolean };
    return typeof data.proxyConfigured === 'boolean' ? data.proxyConfigured : null;
  } catch {
    return null;
  }
}

/** Version running on the API (package.json / build-version.json), not the JS bundle. */
export async function fetchRuntimeAppVersion(): Promise<string | null> {
  try {
    const res = await fetch(`${PROXY_BASE}/api/health`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const data = (await res.json()) as { appVersion?: string };
    const v = data.appVersion;
    return typeof v === 'string' && v.length > 0 ? v : null;
  } catch {
    return null;
  }
}

export async function getVideoInfo(url: string): Promise<VideoInfo> {
  const res = await fetch(`${PROXY_BASE}/api/facebook/info`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    let message = '';
    if (raw) {
      try {
        const body = JSON.parse(raw) as { error?: string };
        if (typeof body.error === 'string' && body.error.trim()) {
          message = body.error.trim();
        } else {
          message = raw.trim();
        }
      } catch {
        message = raw.trim();
      }
    }
    const statusLabel = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
    throw new Error(message || statusLabel);
  }
  const data = (await res.json()) as VideoInfo & { availableVideoQualities?: VideoInfo['availableVideoQualities'] };
  return {
    ...data,
    availableVideoQualities:
      Array.isArray(data.availableVideoQualities) && data.availableVideoQualities.length > 0
        ? data.availableVideoQualities
        : [{ mergeQuality: 'highest', label: 'Best available', height: 0 }],
  };
}

async function waitForJobComplete(
  jobId: string,
  onProgress?: (pct: number, progressIndeterminate: boolean, extra?: JobStatusExtra) => void,
): Promise<{ fileSize: number; filename: string }> {
  const base = PROXY_BASE || '';
  const qid = encodeURIComponent(jobId);
  for (;;) {
    const res = await fetchWithTransientRetry(`${base}/api/facebook/jobs/${qid}/status`);
    if (!res.ok) {
      const ct = res.headers.get('content-type') || '';
      if (res.status === 404 && !ct.includes('application/json')) {
        throw new Error(
          'Download server is running an old build (missing /status). Stop Node on port 3011 and run: npm run dev:full',
        );
      }
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errBody.error || `Progress status failed (${res.status})`);
    }
    const data = (await res.json()) as {
      pct: number;
      status: string;
      error: string | null;
      progressIndeterminate?: boolean;
      queuePosition?: number;
      queueLength?: number;
      activeJobs?: number;
      maxConcurrentJobs?: number;
      fileSize?: number;
      filename?: string;
    };
    if (data.status === 'error') {
      throw new Error(data.error || 'Download failed');
    }
    const extra: JobStatusExtra = {
      status: data.status,
      queuePosition: typeof data.queuePosition === 'number' ? data.queuePosition : 0,
      queueLength: typeof data.queueLength === 'number' ? data.queueLength : 0,
      activeJobs: typeof data.activeJobs === 'number' ? data.activeJobs : 0,
      maxConcurrentJobs: typeof data.maxConcurrentJobs === 'number' ? data.maxConcurrentJobs : 1,
    };
    onProgress?.(
      typeof data.pct === 'number' ? data.pct : 0,
      data.progressIndeterminate === true,
      extra,
    );
    if (data.status === 'ready') {
      return {
        fileSize: typeof data.fileSize === 'number' ? data.fileSize : 0,
        filename:
          typeof data.filename === 'string' && data.filename
            ? data.filename
            : `facebook-${jobId}`,
      };
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

export async function downloadMedia(
  url: string,
  format: DownloadFormat,
  quality: DownloadQuality,
  onProgress?: (pct: number, progressIndeterminate: boolean, extra?: JobStatusExtra) => void,
  mergeQuality?: string | null,
  includeDetails = false,
  onStarted?: (jobId: string) => void,
  transcriptMode: TranscriptMode = 'captions-first',
): Promise<{ downloadUrl: string; filename: string; fileSize: number }> {
  const base = PROXY_BASE || '';
  const body: Record<string, unknown> = { url, format, quality, includeDetails, transcriptMode };
  if (mergeQuality && (format === 'mp4' || format === 'webm')) {
    body.mergeQuality = mergeQuality;
  }
  const start = await fetch(`${base}/api/facebook/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const startBody = (await start.json().catch(() => ({}))) as {
    jobId?: string;
    error?: string;
  };
  if (!start.ok) {
    throw new Error(startBody.error || `HTTP ${start.status}`);
  }

  const jobId = startBody.jobId;
  if (!jobId) throw new Error('Server did not return a job id');
  onStarted?.(jobId);

  const completed = await waitForJobComplete(jobId, onProgress);
  if (format === 'details') return { downloadUrl: '', filename: '', fileSize: 0 };
  onProgress?.(95, true, statusExtra('fetching-file'));

  const encodedJobId = encodeURIComponent(jobId);
  onProgress?.(99, false, statusExtra('saving-file'));
  if (completed.fileSize < 1000) {
    throw new Error('Downloaded file is too small — extraction may have failed');
  }

  return {
    downloadUrl: `${base}/api/facebook/jobs/${encodedJobId}/file`,
    filename: completed.filename || `facebook-${jobId}.${format}`,
    fileSize: completed.fileSize,
  };
}

export function triggerBrowserDownload(downloadUrl: string, filename: string) {
  const a = document.createElement('a');
  a.href = downloadUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}
