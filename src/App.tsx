import type { TranscriptMode } from './types/details';
import { useState, useCallback, useEffect } from 'react';
import { SettingsPanel } from './features/settings/SettingsPanel';
import { RecentDetails } from './features/details/VideoDetailsPanel';
import { useSettingsStore } from './state/settings-store';
import { initializeLibrary, useLibraryStore } from './state/library-store';
import { TopBar } from './components/layout/TopBar';
import { UrlInput } from './features/search/UrlInput';
import { VideoPreview } from './features/search/VideoPreview';
import { DownloadQueue } from './features/download/DownloadQueue';
import { EmptyState } from './features/download/EmptyState';
import { LibraryView } from './features/library/LibraryView';
import { enqueueDownload } from './services/download-manager';
import { useDownloadStore } from './state/download-store';
import type { Tab, VideoInfo, DownloadFormat, DownloadQuality } from './types';
import { GITHUB_URL, readVersionFromIndexHtml } from './constants';
import { fetchRuntimeAppVersion } from './services/facebook-service';

function applyVersionToDocument(version: string) {
  document.title = `meFacebookDownloader v${version}`;
  let verMeta = document.querySelector('meta[name="application-version"]');
  if (!verMeta) {
    verMeta = document.createElement('meta');
    verMeta.setAttribute('name', 'application-version');
    document.head.appendChild(verMeta);
  }
  verMeta.setAttribute('content', version);
}

export default function App() {
  const [activeTab, setActiveTab] = useState<Tab>('download');
  const [previewVideo, setPreviewVideo] = useState<VideoInfo | null>(null);
  const [displayVersion, setDisplayVersion] = useState(() => readVersionFromIndexHtml());

  useEffect(() => { void initializeLibrary(); }, []);
  const latestDownloadId = useDownloadStore((s) => s.latestDownloadId);
  const hasCurrentDetails = useLibraryStore(s => s.entries.some(e => e.id === latestDownloadId && e.includeDetails));
  const downloads = useDownloadStore((s) => s.downloads);
  const isCollectingDetails = useLibraryStore(s => s.entries.some(entry =>
    entry.includeDetails && entry.jobId &&
    !['complete', 'error', 'interrupted', 'not-requested'].includes(entry.details?.stage || ''),
  ));
  const hasPendingWork = isCollectingDetails || downloads.some(item =>
    item.status === 'queued' || item.status === 'fetching-info' || item.status === 'downloading',
  );
  const visibleDownloads = downloads.filter(d =>
    d.id === latestDownloadId || (d.status !== 'complete' && d.status !== 'error'),
  );

  useEffect(() => {
    let cancelled = false;
    fetchRuntimeAppVersion().then((v) => {
      if (cancelled || !v) return;
      setDisplayVersion(v);
      applyVersionToDocument(v);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleVideoFound = useCallback((info: VideoInfo) => {
    setPreviewVideo(info);
  }, []);

  const handleDownload = useCallback(
    async (
      format: DownloadFormat,
      quality: DownloadQuality,
      mergeQuality?: string | null,
      mergeQualityLabel?: string | null,
      transcriptMode: TranscriptMode = 'captions-first',
    ) => {
      if (!previewVideo) return;

      try {
        const url = previewVideo.sourceUrl;
        await enqueueDownload(url, format, quality, mergeQuality, mergeQualityLabel, useSettingsStore.getState().includeDetails, previewVideo, transcriptMode);
        setPreviewVideo(null);
      } catch (err) {
        console.error('Enqueue failed:', err);
      }
    },
    [previewVideo],
  );

  const handleDismissPreview = useCallback(() => {
    setPreviewVideo(null);
  }, []);

  return (
    <div className="flex flex-col h-full bg-surface-950">
      <TopBar activeTab={activeTab} onTabChange={setActiveTab} hasPendingWork={hasPendingWork} />

      <main className="flex-1 overflow-y-auto p-4 sm:p-6">
        {activeTab === 'download' && (
          <>
            <UrlInput onVideoFound={handleVideoFound} />

            {previewVideo ? (
              <div className="mt-6">
                <VideoPreview
                  key={previewVideo.videoId}
                  video={previewVideo}
                  onDownload={handleDownload}
                  onDismiss={handleDismissPreview}
                />
              </div>
            ) : visibleDownloads.length === 0 && !hasCurrentDetails ? (
              <EmptyState />
            ) : null}

            <DownloadQueue downloads={visibleDownloads} />
            <RecentDetails downloadId={latestDownloadId} />
          </>
        )}

        {activeTab === 'settings' && <SettingsPanel />}
        {activeTab === 'library' && <LibraryView />}
      </main>

      <footer className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-4 px-4 py-2 bg-surface-900 border-t border-surface-700 text-[10px] shrink-0">
        <span className="whitespace-nowrap shrink-0 tabular-nums text-slate-400 font-medium">
          meFacebookDownloader v{displayVersion || '…'}
          <span className="text-slate-600 mx-1.5" aria-hidden="true">|</span>
          <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer" className="text-slate-400 hover:text-white underline underline-offset-2">
            GitHub
          </a>
        </span>
        <span className="text-slate-500 text-center truncate min-w-0 px-1">
          Developed by CNerd dba of LandWorks Services LLC by Michael Kintner
        </span>
        <span className="whitespace-nowrap shrink-0 tabular-nums text-slate-500">
          {downloads.filter((d) => d.status === 'downloading' || d.status === 'fetching-info').length > 0
            ? `${downloads.filter((d) => d.status === 'downloading' || d.status === 'fetching-info').length} active`
            : 'Ready'}
        </span>
      </footer>
    </div>
  );
}
