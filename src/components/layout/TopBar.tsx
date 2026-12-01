import { ChevronDown, Download, Library, Settings } from 'lucide-react';
import { Button } from '../ui/Button';
import type { Tab } from '../../types';

interface TopBarProps {
  activeTab: Tab;
  hasPendingWork: boolean;
  onTabChange: (tab: Tab) => void;
}

export function TopBar({ activeTab, onTabChange, hasPendingWork }: TopBarProps) {
  const local = ['127.0.0.1', 'localhost'].includes(window.location.hostname);
  const downloaders = [
    { name: 'YouTube', port: 3000, host: 'meyoutubedownloader.cnerd.ai' },
    { name: 'Facebook', port: 3010, host: 'mefacebookdownloader.cnerd.ai' },
    { name: 'LinkedIn', port: 3020, host: 'melinkedindownloader.cnerd.ai' },
  ];

  return (
    <header className="flex items-center justify-between px-4 py-2.5 bg-gradient-to-r from-surface-900 via-surface-900 to-surface-850 border-b border-surface-700 shrink-0 gap-2">
      <div className="flex items-center gap-2.5 shrink-0">
        <div className="w-8 h-8 rounded-lg bg-brand-600 flex items-center justify-center shadow-lg shadow-brand-600/20">
          <Download className="w-4.5 h-4.5 text-white" />
        </div>
        <details className="relative z-10" onKeyDown={event => {
          if (event.key === 'Escape' && event.currentTarget.open) {
            event.currentTarget.open = false;
            event.currentTarget.querySelector('summary')?.focus();
          }
        }}>
          <summary aria-label="Switch downloader" className="flex cursor-pointer list-none items-center gap-1 text-sm focus-visible:outline-2 focus-visible:outline-brand-400 [&::-webkit-details-marker]:hidden">
            <span className="flex flex-col">
          <span className="font-bold text-sm text-white tracking-tight leading-tight">
            me<span className="text-brand-400">Facebook</span>Downloader
          </span>
          <span className="text-[10px] text-slate-500 leading-tight hidden sm:block">
            Download Facebook videos and audio
          </span>
            </span>
            <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-slate-400" />
          </summary>
          <nav aria-label="Downloaders" className="absolute top-full left-0 mt-2 w-max rounded-lg border border-surface-700 bg-surface-900 p-1 shadow-lg">
            {downloaders.map(app => app.name === 'Facebook' ? (
              <span key={app.name} aria-current="page" className="block px-3 py-2 text-xs font-semibold text-brand-400">
                {app.name} Downloader
              </span>
            ) : (
              <a
                key={app.name}
                href={local ? `http://${window.location.hostname}:${app.port}/` : `https://${app.host}/`}
                target={hasPendingWork ? '_blank' : undefined}
                rel={hasPendingWork ? 'noopener noreferrer' : undefined}
                className="block rounded px-3 py-2 text-xs text-white hover:bg-surface-800 focus-visible:outline-2 focus-visible:outline-brand-400"
              >
                {app.name} Downloader{hasPendingWork && ' (opens in a new tab)'}
              </a>
            ))}
          </nav>
        </details>
      </div>

      <div className="flex items-center gap-1.5">
        <Button
          variant={activeTab === 'download' ? 'primary' : 'ghost'}
          size="sm"
          icon={<Download className="w-4 h-4" />}
          aria-label="Download"
          onClick={() => onTabChange('download')}
        >
          <span className="hidden sm:inline">Download</span>
        </Button>

        <Button
          variant={activeTab === 'library' ? 'primary' : 'ghost'}
          size="sm"
          icon={<Library className="w-4 h-4" />}
          aria-label="Library"
          onClick={() => onTabChange('library')}
        >
          <span className="hidden sm:inline">Library</span>
        </Button>

        <div className="w-px h-5 bg-surface-700 mx-0.5 hidden sm:block" />

        <Button
          variant={activeTab === 'settings' ? 'primary' : 'ghost'}
          size="sm"
          icon={<Settings className="w-4 h-4" />}
          title="Settings"
          aria-label="Settings"
          aria-current={activeTab === 'settings' ? 'page' : undefined}
          onClick={() => onTabChange('settings')}
        />
      </div>
    </header>
  );
}
