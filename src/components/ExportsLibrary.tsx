import React, { useEffect, useState } from 'react';
import { Download, Film, Share2, Trash2 } from 'lucide-react';
import { ExportedVideoRecord } from '../types';
import { PWAInstallButton } from './PWAInstallButton';

interface ExportsLibraryProps {
  exportsList: ExportedVideoRecord[];
  onDeleteExport: (id: string) => Promise<void>;
  onStartCreating: () => void;
}

export const ExportsLibrary: React.FC<ExportsLibraryProps> = ({
  exportsList,
  onDeleteExport,
  onStartCreating,
}) => {
  const [objectUrls, setObjectUrls] = useState<Record<string, string>>({});

  useEffect(() => {
    const map: Record<string, string> = {};
    exportsList.forEach((item) => {
      map[item.id] = URL.createObjectURL(item.blob);
    });
    setObjectUrls(map);
    return () => {
      Object.values(map).forEach((u) => URL.revokeObjectURL(u));
    };
  }, [exportsList]);

  const handleShare = async (item: ExportedVideoRecord) => {
    const ext = item.mimeType.includes('mp4') ? 'mp4' : 'webm';
    const file = new File([item.blob], `${item.title}.${ext}`, {
      type: item.mimeType,
    });
    if (
      typeof navigator !== 'undefined' &&
      navigator.share &&
      navigator.canShare?.({ files: [file] })
    ) {
      try {
        await navigator.share({
          title: item.title,
          text: 'Created with SwarReel',
          files: [file],
        });
      } catch {
        // user cancelled share
      }
    }
  };

  const formatDuration = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const formatSize = (bytes: number) => {
    const mb = bytes / (1024 * 1024);
    return `${mb.toFixed(1)} MB`;
  };

  const canShareFiles =
    typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  return (
    <div className="space-y-6">
      <PWAInstallButton variant="card" />

      {exportsList.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-10 text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center mx-auto text-slate-500">
            <Film className="w-6 h-6" />
          </div>
          <div className="space-y-1 max-w-md mx-auto">
            <h3 className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
              No Exported Videos Yet
            </h3>
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Render a video in the Video Director tab to save it offline on your phone or computer.
            </p>
          </div>
          <button
            type="button"
            onClick={onStartCreating}
            className="inline-flex items-center justify-center min-h-[44px] px-6 py-2.5 rounded-xl bg-orange-600 hover:bg-orange-700 text-white text-sm font-semibold transition-colors cursor-pointer"
          >
            Open Video Director
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
          {exportsList.map((item) => {
            const url = objectUrls[item.id];
            const ext = item.mimeType.includes('mp4') ? 'mp4' : 'webm';
            return (
              <article
                key={item.id}
                className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden flex flex-col"
              >
                <div className="bg-slate-950 aspect-video flex items-center justify-center">
                  {url ? (
                    <video
                      src={url}
                      poster={item.thumbnailDataUrl}
                      controls
                      playsInline
                      className="w-full h-full object-contain"
                    />
                  ) : null}
                </div>

                <div className="p-4 flex-1 flex flex-col justify-between gap-3">
                  <div>
                    <h4 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {item.title}
                    </h4>
                    <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 font-mono-tabular mt-1">
                      <span>{item.aspectRatio}</span>
                      <span aria-hidden="true">·</span>
                      <span>{formatDuration(item.durationSec)}</span>
                      <span aria-hidden="true">·</span>
                      <span>{formatSize(item.sizeBytes)}</span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                    {url && (
                      <a
                        href={url}
                        download={`${item.title
                          .toLowerCase()
                          .replace(/[^a-z0-9]+/g, '-')}.${ext}`}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 min-h-[40px] px-3 rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold hover:opacity-90"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Download</span>
                      </a>
                    )}

                    {canShareFiles && (
                      <button
                        type="button"
                        onClick={() => handleShare(item)}
                        aria-label={`Share ${item.title}`}
                        className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        <Share2 className="w-4 h-4" />
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => onDeleteExport(item.id)}
                      aria-label={`Delete ${item.title}`}
                      className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
